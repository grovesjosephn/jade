import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import { endBySignal, type ForegroundSignal } from "../adapters/foreground.ts";
import { cancel, fail } from "../adapters/ui.ts";
import type { JadeDiagnostic } from "../core/diagnostics.ts";
import { withAmbient } from "./ambient.ts";
import { isCleanStop, type JadeError } from "./errors.ts";
import { Instrumented } from "./instrument.ts";
import { metrics, observabilityLayer, telemetryEnabled } from "./observability.ts";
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
 * Run a jade program; resolves with its value, rejects with its typed error
 * (a `JadeError`, matchable on `_tag`), or with the defect or an AbortError
 * when it was cancelled.
 */
export async function runJade<A, E>(program: Effect.Effect<A, E, JadeServices>, options: RunOptions = {}): Promise<A> {
  const exit = await runJadeExit(program, options);
  if (Exit.isSuccess(exit)) return exit.value;
  throw causeToThrowable(exit.cause);
}

function causeToThrowable(cause: Cause.Cause<unknown>): unknown {
  const failure = Cause.findErrorOption(cause);
  if (Option.isSome(failure)) return failure.value;
  if (Cause.hasInterruptsOnly(cause)) {
    const e = new Error("jade: cancelled");
    e.name = "AbortError";
    return e;
  }
  return Cause.squash(cause);
}

/**
 * Run a Promise-based body (a command not yet written as an Effect) inside
 * the runtime: its git and other child processes are traced under the
 * current span and killed on interruption. A rejection becomes a defect
 * carrying the original error.
 */
export function fromPromise<A>(body: () => Promise<A>): Effect.Effect<A> {
  return Effect.gen(function* () {
    const context = yield* Effect.context<never>();
    const span = Option.getOrUndefined(yield* Effect.option(Effect.currentSpan));
    const instrument = Context.get(context, Instrumented);
    return yield* Effect.promise((signal) => withAmbient({ context, span, signal, instrument }, body));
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
 * A defect (an unexpected throw) is rethrown unchanged, as citty's own runner
 * expects and tests that stub `process.exit` rely on.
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

  const started = Date.now();
  // A clean stop is classified in place rather than caught: catching would
  // run a handler in a fiber a signal has already interrupted, turning "git
  // failed because of the Ctrl-C" into a bare interruption.
  const traced = program.pipe(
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
      return Effect.all([
        Metric.update(Metric.withAttributes(metrics.commands, { command: options.name, outcome }), 1),
        Metric.update(
          Metric.withAttributes(metrics.commandDuration, { command: options.name }),
          Date.now() - started
        ),
        Effect.logInfo("command finished").pipe(
          Effect.annotateLogs({
            command: options.name,
            outcome,
            duration_ms: Date.now() - started,
            // Only the tag: a failure's message can hold git's stderr and argv.
            ...(Option.isSome(failure) && !cleanStop ? { error_tag: (failure.value as { _tag?: string })._tag ?? "unknown" } : {}),
          })
        ),
      ]);
    }),
    Effect.withSpan(`jade ${options.name}`, { kind: "server", attributes: { "jade.command": options.name } }),
    Effect.annotateLogs({ command: options.name }),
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

  const failure = Cause.findErrorOption(exit.cause);
  if (Option.isSome(failure)) {
    const error = failure.value as JadeError;
    report(error);
    process.exit(error._tag === "CommandFailed" ? (error.exitCode ?? 1) : 1);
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
  throw Cause.squash(exit.cause);
}

/** Print a refusal the way jade always has */
function report(error: JadeError): void {
  if (error._tag === "CommandFailed" && error.silent) return; // already reported by the command
  if (error._tag === "CommandFailed" && error.raw) console.error(error.message);
  else if (error._tag === "CommandFailed" && error.diagnostics && error.diagnostics.length > 0) {
    fail(error.diagnostics as JadeDiagnostic[], error.footer);
  } else cancel(error.message);
}

export { effectCommand } from "./command-tree.ts";
