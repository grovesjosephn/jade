/**
 * The one way jade spawns an external program: argv straight to `Bun.spawn`,
 * never through a shell (no `sh -c`, no Bun shell interpreter, no string
 * parsing), with stdin closed so a child can't block waiting on a prompt.
 *
 * git, gh, tmux, Rex and herdr-tui all go through here. `jade exec --shell` is the
 * only place a shell is ever involved, and only when asked for.
 */
import { basename } from "node:path";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Metric from "effect/Metric";
import { currentAmbient } from "../runtime/ambient.ts";
import { Instrumented, runAmbient } from "../runtime/instrument.ts";
import { metrics } from "../runtime/observability.ts";
import { CurrentRun, workAttributes } from "../runtime/run-context.ts";

export interface ProcessResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface ProcessOptions {
  cwd?: string;
  /** Merged over the parent environment; an `undefined` value removes the variable */
  env?: Record<string, string | undefined>;
  /** Kills the child (SIGTERM) when aborted */
  signal?: AbortSignal;
  /** Non-zero exits that are answers, not failures; only logs, spans and metrics look at it */
  expected?: ExpectedExit;
}

/**
 * Says whether a non-zero exit is an ordinary answer to the question asked
 * ("no such ref", "not an ancestor"). Declare it on calls that ask a question,
 * and only for the exit that means "no": git answers most of them with 1 and
 * keeps 128 for real errors. `exits` and `exitSaying` build one.
 */
export type ExpectedExit = (result: ProcessResult) => boolean;

/** These exit codes are answers: `expected: exits(1)` */
export const exits =
  (...codes: number[]): ExpectedExit =>
  (r) =>
    codes.includes(r.exitCode);

/** For a program that uses one code for the answer and for real errors: this code, with this on stderr */
export const exitSaying =
  (code: number, stderr: RegExp): ExpectedExit =>
  (r) =>
    r.exitCode === code && stderr.test(r.stderr);

type Outcome = "ok" | "expected_nonzero" | "nonzero" | "spawn_failed" | "killed";

function outcomeOf(result: ProcessResult, expected: ExpectedExit | undefined): Outcome {
  if (result.exitCode === 0) return "ok";
  if (expected?.(result)) return "expected_nonzero";
  return result.exitCode === 127 ? "spawn_failed" : "nonzero";
}

/**
 * What a program that failed ends its span with, so the span has error status
 * although `runProcessEffect` itself succeeds. A tag and nothing else: no argv
 * or stderr.
 */
const FAILURES = {
  nonzero: { _tag: "UnexpectedExit" },
  spawn_failed: { _tag: "SpawnFailed" },
} as const;

/**
 * Resolve a program once: an explicit override from the environment, else the
 * first match on PATH, else the bare name (so a missing program still fails
 * with a readable error from the spawn).
 */
export function resolveBin(name: string, overrideEnvVar?: string): string {
  const override = overrideEnvVar ? process.env[overrideEnvVar] : undefined;
  return override || Bun.which(name) || name;
}

/** The name a span and metric use for a program: `git`, not `/usr/bin/git` */
function programName(bin: string): string {
  return basename(bin) || bin;
}

/**
 * The subcommands jade runs, per program: the only words that may be
 * recorded as `process.subcommand` in spans and logs. A fixed list, because
 * an argument shaped like a subcommand can still be a secret or a path.
 */
const KNOWN_SUBCOMMANDS: Record<string, ReadonlySet<string>> = {
  git: new Set([
    "add", "branch", "cat-file", "checkout", "clone", "commit", "config", "diff", "fetch", "for-each-ref",
    "hash-object", "init", "log", "ls-files", "ls-remote", "merge", "merge-base", "pull", "push", "read-tree",
    "remote", "reset", "rev-list", "rev-parse", "show", "show-ref", "stash", "status", "switch", "symbolic-ref",
    "tag", "update-index", "update-ref", "worktree", "write-tree",
  ]),
  gh: new Set(["api", "auth", "pr", "repo"]),
  herdr: new Set(["pane", "tab", "workspace"]),
  hc: new Set(["get", "kill", "ls", "read", "rm", "run", "send", "wait"]),
  tmux: new Set(["attach-session", "has-session", "new-session", "new-window", "select-window", "switch-client"]),
  rex: new Set(["client", "do", "ls", "new", "window"]),
};

/**
 * The subcommand of a program jade drives (`git worktree`, `gh repo`), past
 * git's `-c key=value` and `-C dir` (and Rex's `-C client`), when it's one of KNOWN_SUBCOMMANDS;
 * otherwise undefined. Never any other argument.
 */
function subcommandOf(program: string, args: string[]): string | undefined {
  const known = KNOWN_SUBCOMMANDS[program];
  if (!known) return undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "-c" || a === "-C") {
      i++;
      continue;
    }
    if (a.startsWith("-")) continue;
    return known.has(a) ? a : undefined;
  }
  return undefined;
}

/**
 * Spawn and capture. Never rejects: a program that can't be started is exit
 * code 127. An aborted `signal` kills the child (SIGTERM).
 */
async function spawnCapture(
  bin: string,
  args: string[],
  opts: ProcessOptions,
  signal: AbortSignal | undefined
): Promise<ProcessResult> {
  try {
    const env: Record<string, string | undefined> = { ...process.env, ...opts.env };
    for (const key of Object.keys(env)) if (env[key] === undefined) delete env[key];
    const proc = Bun.spawn([bin, ...args], {
      cwd: opts.cwd ?? process.cwd(),
      env: env as Record<string, string>,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      signal,
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { stdout, stderr, exitCode };
  } catch (error) {
    return {
      stdout: "",
      stderr: `could not run ${bin}: ${error instanceof Error ? error.message : String(error)}`,
      exitCode: 127,
    };
  }
}

/**
 * `runProcess` as an Effect: a `process.<program>` span (program, subcommand,
 * exit code, outcome, app and workspace as attributes, never the full argv,
 * which can hold URLs and paths), its metrics, a log line, and interruption
 * killing the child. Like `runProcess` it never fails: a non-zero exit is a
 * result. One `opts.expected` doesn't cover ends the span as an error and logs
 * at warn; the caller still gets the result either way. With `Instrumented`
 * off there is no span, count or log line, only the spawn and its interruption.
 */
export function runProcessEffect(
  bin: string,
  args: string[],
  opts: ProcessOptions = {}
): Effect.Effect<ProcessResult> {
  let started = 0;
  const spawn = Effect.tryPromise((signal) => {
    started = Date.now();
    return spawnCapture(bin, args, opts, anySignal(signal, opts.signal));
  }).pipe(Effect.orDie);
  return Effect.contextWith((context: Context.Context<never>) => {
    if (!Context.get(context, Instrumented)) return spawn;
    const program = programName(bin);
    const subcommand = subcommandOf(program, args);
    const run = Context.get(context, CurrentRun);
    // JADE_GIT_BIN and the like can name any file, so a label is one of a fixed set.
    const labels = { program: Object.hasOwn(KNOWN_SUBCOMMANDS, program) ? program : "other", subcommand: subcommand ?? "other" };
    const command = run?.command ?? "none";
    let result: ProcessResult | undefined;
    let outcome: Outcome = "killed";
    return spawn.pipe(
      Effect.flatMap((r) => {
        result = r;
        outcome = outcomeOf(r, opts.expected);
        const failure = outcome === "nonzero" || outcome === "spawn_failed" ? FAILURES[outcome] : undefined;
        return Effect.annotateCurrentSpan({ "process.exit_code": r.exitCode, "process.outcome": outcome }).pipe(
          Effect.andThen(failure ? Effect.fail(failure) : Effect.succeed(r))
        );
      }),
      Effect.onExit(() => {
        const elapsed = Date.now() - started;
        const failure = outcome === "nonzero" || outcome === "spawn_failed" ? FAILURES[outcome] : undefined;
        if (run) {
          run.processes++;
          run.processMs += elapsed;
          if (failure) run.unexpected++;
        }
        return Effect.all([
          Metric.update(Metric.withAttributes(metrics.processes, { command, ...labels, outcome }), 1),
          Metric.update(Metric.withAttributes(metrics.processDuration, labels), elapsed),
          failure
            ? Metric.update(Metric.withAttributes(metrics.errors, { command, tag: failure._tag }), 1)
            : Effect.void,
          Effect.logWithLevel(failure ? "Warn" : "Debug")("ran", program, subcommand ?? "").pipe(
            Effect.annotateLogs({
              program,
              subcommand: subcommand ?? "",
              outcome,
              exit_code: result?.exitCode ?? -1,
              duration_ms: elapsed,
            })
          ),
        ]);
      }),
      Effect.withSpan(`process.${program}`, {
        kind: "client",
        attributes: {
          "process.program": program,
          ...(subcommand ? { "process.subcommand": subcommand } : {}),
          ...workAttributes(context, "jade."),
        },
      }),
      // The failure was for the span; the caller gets the result it always did.
      Effect.catch(() => Effect.succeed(result!))
    );
  });
}

/** Either signal aborting; undefined when there is neither */
function anySignal(a: AbortSignal | undefined, b: AbortSignal | undefined): AbortSignal | undefined {
  return a && b ? AbortSignal.any([a, b]) : (a ?? b);
}

/**
 * Run `bin args...` and capture its output. A program that can't be started
 * (missing, not executable) is an ordinary result with exit code 127, like a
 * shell reports it, not a thrown error.
 *
 * Inside a jade Effect run it's traced and counted, and a cancelled command
 * kills the child; `opts.signal` does the same by hand. Outside one it's the
 * plain spawn it always was. In a run with `Instrumented` off it's the plain
 * spawn plus the run's AbortSignal: no span, count or extra fiber.
 */
export async function runProcess(bin: string, args: string[], opts: ProcessOptions = {}): Promise<ProcessResult> {
  const ambient = currentAmbient();
  if (!ambient?.context) return spawnCapture(bin, args, opts, opts.signal);
  if (ambient.instrument === false) return spawnCapture(bin, args, opts, anySignal(ambient.signal, opts.signal));
  return runAmbient(runProcessEffect(bin, args, opts), programName(bin));
}
