import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import { endBySignal, type ForegroundSignal } from "../adapters/foreground.ts";
import { cancel, fail } from "../adapters/ui.ts";
import type { JadeDiagnostic } from "../core/diagnostics.ts";
import { type CommandFailed, type HubNotFound, isCallError, isCleanStop, type JadeError } from "./errors.ts";
import { Instrumented } from "./instrument.ts";
import { metrics, observabilityLayer, telemetryEnabled } from "./observability.ts";
import { CurrentRun, type RunTally } from "./run-context.ts";
import { servicesLayer, type JadeBackends, type JadeServices } from "./services.ts";

/**
 * Running jade's Effect programs.
 *
 * - `jadeLayer` is every service plus logging/OTLP as the environment asks.
 * - `runJadeExit` / `runJade` run a program with it: the entry point for
 *   anything embedding jade (the MCP server, scripts). Each run builds the
 *   layer in its own scope and closes it before returning, so OTLP is flushed
 *   and nothing is left running.
 * - `runCommand` is the CLI boundary every citty command goes through: a root
 *   span, command metrics, Ctrl-C/SIGTERM interrupting the program (and
 *   killing the git it's waiting on), then the refusal printed and the exit
 *   code set only after all of that has finished. Per-call spans and metrics
 *   (backends, processes) are recorded only when JADE_LOG_LEVEL or an OTLP
 *   endpoint is set; `runJade` always records them.
 */

export interface RunOptions {
  /** Backends in place of the real ones (tests, MCP) */
  backends?: JadeBackends;
  /** Cancels the run: the program is interrupted and its child processes killed */
  signal?: AbortSignal;
  /** Environment for logging/OTLP settings (default: process.env) */
  env?: Record<string, string | undefined>;
}

/**
 * Every service, plus logging and OTLP as `env` asks
 *
 * @public
 */
export function jadeLayer(backends?: JadeBackends, env?: Record<string, string | undefined>): Layer.Layer<JadeServices> {
  return Layer.merge(servicesLayer(backends), observabilityLayer(env));
}

/**
 * Run a jade program to its Exit (never rejects)
 *
 * @public
 */
export function runJadeExit<A, E>(
  program: Effect.Effect<A, E, JadeServices>,
  options: RunOptions = {}
): Promise<Exit.Exit<A, E>> {
  return Effect.runPromiseExit(program.pipe(Effect.provide(jadeLayer(options.backends, options.env))), {
    signal: options.signal,
  });
}

/**
 * Run a jade program; resolves with its value, rejects with `CommandFailed` or
 * `HubNotFound` when jade refused, with the original error when a call or the
 * program threw (a `GitError`, say), or with an AbortError when it was
 * cancelled. `runJadeExit` keeps the typed failure.
 */
export async function runJade<A, E>(program: Effect.Effect<A, E, JadeServices>, options: RunOptions = {}): Promise<A> {
  const exit = await runJadeExit(program, options);
  if (Exit.isSuccess(exit)) return exit.value;
  throw causeToThrowable(exit.cause);
}

function causeToThrowable(cause: Cause.Cause<unknown>): unknown {
  if (Cause.hasInterruptsOnly(cause)) {
    const e = new Error("jade: cancelled");
    e.name = "AbortError";
    return e;
  }
  return original(Cause.squash(cause));
}

/** The error as it was thrown, for whoever isn't an Effect program */
const original = (error: unknown): unknown => (isCallError(error) ? error.cause : error);

/**
 * Measure a program as one run of `name` (a command, or "mcp <tool>"): its
 * duration, how it ended, and the programs it started, as metrics and one
 * "command finished" log line. The exit is passed through untouched.
 */
export function observeRun<A, E, R>(name: string, program: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> {
  return Effect.suspend(() => {
    const started = Date.now();
    const run: RunTally = { command: name, processes: 0, unexpected: 0, processMs: 0 };
    // A clean stop is classified in place rather than caught: catching would
    // run a handler in a fiber a signal has already interrupted, turning "git
    // failed because of the Ctrl-C" into a bare interruption.
    return program.pipe(
      Effect.onExit((exit) => {
        const failure = Exit.isFailure(exit) ? Cause.findErrorOption(exit.cause) : Option.none();
        const cleanStop = Option.isSome(failure) && isCleanStop(failure.value);
        const outcome =
          Exit.isSuccess(exit) || cleanStop
            ? "ok"
            : Cause.hasInterruptsOnly(exit.cause)
              ? "interrupted"
              : Option.isSome(failure)
                ? "failed"
                : "error";
        const elapsed = Date.now() - started;
        // Only the tag: a failure's message can hold git's stderr and argv.
        const tag =
          Option.isSome(failure) && !cleanStop ? ((failure.value as { _tag?: string })._tag ?? "unknown") : undefined;
        const counted = tag ?? (outcome === "error" ? "Defect" : undefined);
        return Effect.all([
          Metric.update(Metric.withAttributes(metrics.commandDuration, { command: name, outcome }), elapsed),
          counted ? Metric.update(Metric.withAttributes(metrics.errors, { command: name, tag: counted }), 1) : Effect.void,
          Effect.logInfo("command finished").pipe(
            Effect.annotateLogs({
              outcome,
              duration_ms: elapsed,
              processes: run.processes,
              unexpected_failures: run.unexpected,
              process_ms: run.processMs,
              ...(tag ? { error_tag: tag } : {}),
            })
          ),
        ]);
      }),
      Effect.annotateLogs({ command: name }),
      Effect.provideService(CurrentRun, run)
    );
  });
}

// ---------------------------------------------------------------------------
// The CLI boundary

export interface CommandOptions {
  /** e.g. "workspace remove" */
  name: string;
  backends?: JadeBackends;
  /**
   * "handle" (default): SIGINT/SIGTERM interrupt the program, its child
   * processes are killed, and jade exits 130/143 once cleanup has run.
   * "passthrough": jade installs no handler, for commands that hand the
   * terminal to a child (exec, tmux attach); the child gets the signal and
   * decides.
   */
  signals?: "handle" | "passthrough";
}

/**
 * How `runCommand` ends jade after SIGINT/SIGTERM, once cleanup is done: by
 * the same signal, so a calling shell loop stops too. The test preload swaps
 * in `process.exit(130/143)`, since re-raising would kill the test runner.
 *
 * @internal
 */
export const signalEnding: { end: (signal: ForegroundSignal) => unknown } = { end: endBySignal };


/**
 * Run a command's program and finish the way jade commands always have:
 * nothing on success, a refusal printed (text, or JSON on stderr in --json
 * mode) and `process.exit(code)` on failure. The exit comes last, after the
 * program's finalizers, spans, metrics and OTLP flush.
 *
 * A failed call that no one handled, and a defect, are rethrown as they were
 * first thrown: citty prints the error and exits 1.
 */
export async function runCommand<E extends JadeError>(
  program: Effect.Effect<void, E, JadeServices>,
  options: CommandOptions
): Promise<void> {
  const controller = new AbortController();
  let received: ForegroundSignal | undefined;
  const handlers = new Map<NodeJS.Signals, () => void>();
  if (options.signals !== "passthrough") {
    for (const sig of ["SIGINT", "SIGTERM"] as const) {
      const handler = () => {
        // A second signal while cleanup runs: stop waiting, and die of it.
        if (received) {
          for (const [s, h] of handlers) process.off(s, h);
          void signalEnding.end(sig);
          return;
        }
        received = sig;
        controller.abort();
      };
      handlers.set(sig, handler);
      process.on(sig, handler);
    }
  }

  const traced = observeRun(options.name, program).pipe(
    Effect.withSpan(`jade ${options.name}`, { kind: "server", attributes: { "jade.command": options.name } }),
    // With logging and OTLP off nothing can see a span or metric once the
    // process exits, so only the root span and command metrics above are
    // kept: each git call is then a plain spawn (still killed on Ctrl-C),
    // not a span, count and nested fiber.
    Effect.provideService(Instrumented, telemetryEnabled())
  );

  let exit: Exit.Exit<void, E>;
  try {
    exit = await runJadeExit(traced, { backends: options.backends, signal: controller.signal });
  } finally {
    for (const [sig, handler] of handlers) process.off(sig, handler);
  }
  if (Exit.isSuccess(exit)) return;

  const failure = Cause.findErrorOption<JadeError>(exit.cause);
  if (Option.isSome(failure) && !isCallError(failure.value)) {
    report(failure.value);
    process.exit(failure.value._tag === "CommandFailed" ? (failure.value.exitCode ?? 1) : 1);
  }
  if (Cause.hasInterruptsOnly(exit.cause)) {
    cancel("Cancelled");
    // Interrupted by a signal: die of it, as a shell expects. Interrupted
    // otherwise (an embedding host's AbortSignal): exit 130.
    if (received) {
      await signalEnding.end(received);
      return;
    }
    process.exit(130);
  }
  throw original(Cause.squash(exit.cause));
}

/** Print a refusal the way jade always has */
function report(error: CommandFailed | HubNotFound): void {
  if (error._tag === "CommandFailed" && error.silent) return; // already reported by the command
  if (error.raw) console.error(error.message);
  else if (error._tag === "CommandFailed" && error.diagnostics && error.diagnostics.length > 0) {
    fail(error.diagnostics as JadeDiagnostic[], error.footer);
  } else cancel(error.message);
}

export { effectCommand } from "./command-tree.ts";
export { fromPromise } from "./instrument.ts";
