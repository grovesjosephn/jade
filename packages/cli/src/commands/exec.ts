import { defineCommand } from "citty";
import * as Effect from "effect/Effect";
import { log } from "../adapters/ui.ts";
import { resolveWorkspace } from "../core/workspace.ts";
import type { FileSystemBackend } from "../adapters/fs-backend.ts";
import {
  endBySignal,
  type ForegroundSignal,
  foregroundSignals,
  killOnAbort,
  runChild,
} from "../adapters/foreground.ts";
import { hubArgs } from "../core/hub.ts";
import { requireHub, requireWorkspace } from "../core/require-hub.ts";
import { CommandFailed } from "../runtime/errors.ts";
import { attemptOrDie } from "../runtime/instrument.ts";
import { effectCommand, runCommand } from "../runtime/runtime.ts";
import { Files } from "../runtime/services.ts";

interface ExecResult {
  exitCode: number;
  /** Combined stdout+stderr, only when captured */
  output?: string;
  /** The signal that ended the command, if one did */
  signal?: string;
}

/**
 * Runs one command in one app directory. `capture` buffers output (used for
 * --parallel so apps don't interleave); otherwise output streams straight to
 * the terminal. Injected so tests never spawn processes.
 */
export type ExecRunner = (
  argv: string[],
  opts: { cwd: string; env: Record<string, string>; capture: boolean; signal?: AbortSignal }
) => Promise<ExecResult>;

const defaultExecRunner: ExecRunner = async (argv, { cwd, env, capture, signal }) => {
  try {
    const proc = Bun.spawn(argv, {
      cwd,
      env: { ...process.env, ...env },
      stdin: capture ? "ignore" : "inherit",
      stdout: capture ? "pipe" : "inherit",
      stderr: capture ? "pipe" : "inherit",
    });
    killOnAbort(proc, signal);
    if (!capture) {
      const exitCode = await proc.exited;
      return { exitCode, signal: proc.signalCode ?? undefined };
    }
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { exitCode, output: stdout + stderr, signal: proc.signalCode ?? undefined };
  } catch (error) {
    // e.g. command not found
    const message = `jade exec: ${error instanceof Error ? error.message : String(error)}\n`;
    if (!capture) process.stderr.write(message);
    return { exitCode: 127, output: message };
  }
};

/**
 * Split argv at the first `--`: everything after it is the command. With
 * `shell`, the command must be one string and runs as `sh -c <string>`; that
 * is the only way jade ever starts a shell, and only when asked.
 * Returns null when there is no command, or `shell` has not exactly one string.
 */
export function parseExecCommand(rawArgs: string[], shell = false): string[] | null {
  const sep = rawArgs.indexOf("--");
  if (sep === -1) return null;
  const command = rawArgs.slice(sep + 1);
  if (command.length === 0) return null;
  if (shell) return command.length === 1 ? ["sh", "-c", command[0]!] : null;
  return command;
}

/** One argument with whitespace is almost certainly a shell string, which now needs --shell. */
function looksLikeShellString(command: string[]): boolean {
  return command.length === 1 && /\s/.test(command[0]!);
}

/**
 * `jade exec` as an Effect. Commands run as foreground jobs: Ctrl-C goes to the
 * running command, and the run stops once that has exited because of it,
 * succeeding with the signal (the command then ends jade by it). A command that
 * handles Ctrl-C and exits 0 lets the run go on, as in a shell loop. Any other
 * failure is reported at the end and exits 1.
 */
export const execEffect = Effect.fn("jade.exec")(function* (
  args: Record<string, unknown>,
  rawArgs: string[],
  runner: ExecRunner = defaultExecRunner
) {
  const useShell = Boolean(args.shell);
  const command = parseExecCommand(rawArgs, useShell);
  if (!command) {
    return yield* new CommandFailed({
      message: useShell
        ? `--shell takes one quoted command: jade exec --shell -- 'a && b'`
        : `Usage: jade exec [-g workspace] [--apps a,b] [--parallel] [--shell] -- <command...>`,
    });
  }
  if (!useShell && looksLikeShellString(rawArgs.slice(rawArgs.indexOf("--") + 1))) {
    return yield* new CommandFailed({
      message:
        `'${command[0]}' is one argument with spaces, so it would be run as a program name. ` +
        `Pass the words separately (jade exec -- git status) or use --shell for a shell command (jade exec --shell -- '${command[0]}').`,
    });
  }

  const hub = yield* requireHub(args);
  const files = yield* Files;

  const workspaceName = yield* requireWorkspace(hub, args.group as string | undefined, "Name one with -g <workspace>.");

  const workspace = yield* attemptOrDie("resolveWorkspace", () => resolveWorkspace(hub, workspaceName, files.backend));
  let apps = workspace.apps.filter((a) => a.present);

  if (args.apps !== undefined) {
    const requested = (args.apps as string).split(",").map((a) => a.trim()).filter(Boolean);
    const missing = requested.filter((r) => !apps.some((a) => a.name === r));
    if (missing.length > 0) {
      return yield* new CommandFailed({
        message: `Not in '${workspaceName}': ${missing.join(", ")}. Present: ${apps.map((a) => a.name).join(", ") || "none"}`,
      });
    }
    apps = apps.filter((a) => requested.includes(a.name));
  }

  if (apps.length === 0) return yield* new CommandFailed({ message: `No apps in '${workspaceName}'.` });

  const parallel = Boolean(args.parallel);
  const header = (name: string) => `\n── ${name} ──`;
  // JADE_GROUP and JADE_ROOT are the pre-0.4 names, kept so existing scripts keep working.
  const envFor = (name: string) => ({
    JADE_APP: name,
    JADE_WORKSPACE: workspaceName,
    JADE_HUB: hub,
    JADE_GROUP: workspaceName,
    JADE_ROOT: hub,
  });
  const failed: { name: string; exitCode: number }[] = [];

  const stoppedBy = yield* Effect.scoped(
    Effect.gen(function* () {
      // Captured commands don't have the terminal, so a second Ctrl-C stops them.
      const signals = yield* foregroundSignals({ secondInterrupt: parallel ? "stop" : "wait" });
      const runIn = (app: { name: string; path: string }, capture: boolean) =>
        runChild(
          (signal) => runner(command, { cwd: app.path, env: envFor(app.name), capture, signal }),
          signals.signal
        ).pipe(Effect.withSpan("jade.exec.app", { attributes: { "jade.app": app.name } }));
      const note = (name: string, exitCode: number) => {
        if (exitCode !== 0) failed.push({ name, exitCode });
      };

      if (parallel) {
        yield* Effect.forEach(
          apps,
          (app) =>
            runIn(app, true).pipe(
              Effect.map((result) => {
                // Print as each finishes so fast apps aren't held behind slow ones.
                console.log(header(app.name));
                if (result.output) process.stdout.write(result.output.endsWith("\n") ? result.output : `${result.output}\n`);
                note(app.name, result.exitCode);
              })
            ),
          { concurrency: "unbounded", discard: true }
        );
        return signals.received();
      }

      for (const app of apps) {
        console.log(header(app.name));
        const result = yield* runIn(app, false);
        note(app.name, result.exitCode);
        const received = signals.received();
        if (result.signal === "SIGINT") return received ?? "SIGINT";
        if (received === "SIGTERM" || (received && result.exitCode !== 0)) return received;
      }
      return undefined;
    })
  );
  if (stoppedBy) return stoppedBy;

  console.log("");
  const ok = apps.length - failed.length;
  if (failed.length === 0) {
    log.success(`${ok}/${apps.length} succeeded in '${workspaceName}'`);
    return undefined;
  }
  log.error(
    `${failed.length}/${apps.length} failed in '${workspaceName}': ` +
      failed.map((f) => `${f.name} (exit ${f.exitCode})`).join(", ")
  );
  return yield* new CommandFailed({ message: "", silent: true });
});

export function makeExecCommand(
  fs?: FileSystemBackend,
  runner: ExecRunner = defaultExecRunner,
  endBy: (signal: ForegroundSignal) => unknown = endBySignal
) {
  return effectCommand(
    defineCommand({
      meta: {
        name: "exec",
        description:
          "Run a command in every app of a workspace: jade exec [-g workspace] [--apps a,b] [--parallel] [--shell] -- <command...>",
      },
      args: {
        group: {
          type: "string",
          alias: "g",
          description: "Workspace to run in (defaults to the current workspace, or 'main')",
        },
        apps: {
          type: "string",
          description: "Comma-separated apps to run in (default: every app present in the workspace)",
        },
        parallel: {
          type: "boolean",
          alias: "p",
          description: "Run in all apps at once; each app's output is printed when it finishes",
          default: false,
        },
        shell: {
          type: "boolean",
          description: "Run the command through sh -c; it must be one quoted string ('a && b'). Without this, the command is run directly, with no shell.",
          default: false,
        },
        ...hubArgs,
      },
      async run({ args, rawArgs }) {
        let stoppedBy: ForegroundSignal | undefined;
        const program = execEffect(args, rawArgs ?? [], runner).pipe(
          Effect.map((signal) => {
            stoppedBy = signal;
          })
        );
        await runCommand(program, { name: "exec", signals: "passthrough", backends: { fs } });
        // Last, so spans, metrics and handlers are done with first.
        if (stoppedBy) await endBy(stoppedBy);
      },
    })
  );
}

export default makeExecCommand();
