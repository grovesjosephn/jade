import { defineCommand } from "citty";
import { cancel, log } from "../adapters/ui.ts";
import { getCurrentWorkspace, listWorktreeDirs } from "../core/layout.ts";
import { resolveWorkspace } from "../core/workspace.ts";
import { type FileSystemBackend, realFileSystemBackend } from "../adapters/fs-backend.ts";
import { hubArgs, resolveHub } from "../core/hub.ts";

interface ExecResult {
  exitCode: number;
  /** Combined stdout+stderr, only when captured */
  output?: string;
}

/**
 * Runs one command in one app directory. `capture` buffers output (used for
 * --parallel so apps don't interleave); otherwise output streams straight to
 * the terminal. Injected so tests never spawn processes.
 */
export type ExecRunner = (
  argv: string[],
  opts: { cwd: string; env: Record<string, string>; capture: boolean }
) => Promise<ExecResult>;

const defaultExecRunner: ExecRunner = async (argv, { cwd, env, capture }) => {
  try {
    const proc = Bun.spawn(argv, {
      cwd,
      env: { ...process.env, ...env },
      stdin: capture ? "ignore" : "inherit",
      stdout: capture ? "pipe" : "inherit",
      stderr: capture ? "pipe" : "inherit",
    });
    if (!capture) return { exitCode: await proc.exited };
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { exitCode, output: stdout + stderr };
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

export function makeExecCommand(
  fs: FileSystemBackend = realFileSystemBackend,
  runner: ExecRunner = defaultExecRunner
) {
  return defineCommand({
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
      const useShell = Boolean(args.shell);
      const command = parseExecCommand(rawArgs ?? [], useShell);
      if (!command) {
        cancel(
          useShell
            ? `--shell takes one quoted command: jade exec --shell -- 'a && b'`
            : `Usage: jade exec [-g workspace] [--apps a,b] [--parallel] [--shell] -- <command...>`
        );
        process.exit(1);
      }
      if (!useShell && looksLikeShellString(rawArgs!.slice(rawArgs!.indexOf("--") + 1))) {
        cancel(
          `'${command[0]}' is one argument with spaces, so it would be run as a program name. ` +
            `Pass the words separately (jade exec -- git status) or use --shell for a shell command (jade exec --shell -- '${command[0]}').`
        );
        process.exit(1);
      }

      const hub = await resolveHub(args, fs);

      if (!hub) {
        cancel(`Not in a jade hub. Run 'jade init' first.`);
        process.exit(1);
      }

      const workspaceName =
        (args.group as string | undefined) || getCurrentWorkspace(hub, process.cwd()) || "main";
      const workspaces = await listWorktreeDirs(hub, fs);
      if (!workspaces.includes(workspaceName)) {
        cancel(`Workspace '${workspaceName}' not found. See 'jade workspace list'.`);
        process.exit(1);
      }

      const workspace = await resolveWorkspace(hub, workspaceName, fs);
      let apps = workspace.apps.filter((a) => a.present);

      if (args.apps !== undefined) {
        const requested = (args.apps as string).split(",").map((a) => a.trim()).filter(Boolean);
        const missing = requested.filter((r) => !apps.some((a) => a.name === r));
        if (missing.length > 0) {
          cancel(
            `Not in '${workspaceName}': ${missing.join(", ")}. Present: ${apps.map((a) => a.name).join(", ") || "none"}`
          );
          process.exit(1);
        }
        apps = apps.filter((a) => requested.includes(a.name));
      }

      if (apps.length === 0) {
        cancel(`No apps in '${workspaceName}'.`);
        process.exit(1);
      }

      const parallel = args.parallel as boolean;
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

      if (parallel) {
        await Promise.all(
          apps.map(async (app) => {
            const result = await runner(command, { cwd: app.path, env: envFor(app.name), capture: true });
            // Print as each finishes so fast apps aren't held behind slow ones.
            console.log(header(app.name));
            if (result.output) process.stdout.write(result.output.endsWith("\n") ? result.output : `${result.output}\n`);
            if (result.exitCode !== 0) failed.push({ name: app.name, exitCode: result.exitCode });
          })
        );
      } else {
        for (const app of apps) {
          console.log(header(app.name));
          const result = await runner(command, { cwd: app.path, env: envFor(app.name), capture: false });
          if (result.exitCode !== 0) failed.push({ name: app.name, exitCode: result.exitCode });
        }
      }

      console.log("");
      const ok = apps.length - failed.length;
      if (failed.length === 0) {
        log.success(`${ok}/${apps.length} succeeded in '${workspaceName}'`);
        return;
      }
      log.error(
        `${failed.length}/${apps.length} failed in '${workspaceName}': ` +
          failed.map((f) => `${f.name} (exit ${f.exitCode})`).join(", ")
      );
      process.exit(1);
    },
  });
}

export default makeExecCommand();
