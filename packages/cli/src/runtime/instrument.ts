import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as Tracer from "effect/Tracer";
import { currentAmbient, withAmbient } from "./ambient.ts";
import { BackendError } from "./errors.ts";
import { metrics } from "./observability.ts";

/**
 * Bridges jade's Promise-based backends and the Effect runtime, both ways.
 *
 * - `callBackend` runs one backend call as an Effect: a span named
 *   `<service>.<method>`, a `jade_backend_call_total` count, interruption
 *   passed down as an AbortSignal, and a thrown error turned into a typed
 *   `BackendError` (with the original kept as `cause`).
 * - `instrumentBackend` wraps a whole backend object so its methods do the same
 *   when Promise code calls them from inside an Effect run, and nothing at all
 *   outside one. Core functions keep taking a plain `GitBackend` and still
 *   show up in the trace.
 *
 * Both are switched off by `Instrumented` (false only for a CLI command run
 * with logging and OTLP off, where no span or metric could ever be seen):
 * a call then keeps its AbortSignal and typed error but makes no span, count
 * or nested fiber. In a cold CLI process that per-call work was most of the
 * runtime's cost (see docs/decisions/0002-cli-startup.md).
 */

/**
 * Whether backend calls and processes get their own spans and metrics.
 * Default true: `runJade` (MCP, tests, scripts) always records them.
 * `runCommand` sets it false when neither JADE_LOG_LEVEL nor an OTLP endpoint
 * is set.
 */
export const Instrumented = Context.Reference<boolean>("jade/Instrumented", { defaultValue: () => true });

/** The async methods of a backend, as Effects that fail with `BackendError` */
export type Lifted<T> = {
  readonly [K in keyof T]: T[K] extends (...args: infer A) => Promise<infer R>
    ? (...args: A) => Effect.Effect<R, BackendError>
    : never;
};

/** The span a backend call runs under (its own `<service>.<method>`) */
const spanOf = (context: Context.Context<never>) => Context.getOrUndefined(context, Tracer.ParentSpan);

/** `jade_backend_call_total` bound to its attributes, made once per combination */
const backendCounters = new Map<string, Metric.Metric<number, unknown>>();
function backendCounter(service: string, method: string, outcome: string) {
  const key = `${service}\0${method}\0${outcome}`;
  let counter = backendCounters.get(key);
  if (!counter) {
    counter = Metric.withAttributes(metrics.backendCalls, { service, method, outcome }) as Metric.Metric<number, unknown>;
    backendCounters.set(key, counter);
  }
  return counter;
}

/**
 * Run `thunk` (a backend call) as an interruptible Effect whose throw is a
 * `BackendError`; traced and counted unless `Instrumented` is off.
 */
function callBackend<T>(
  service: string,
  method: string,
  thunk: () => Promise<T>,
  attributes?: Record<string, unknown>
): Effect.Effect<T, BackendError> {
  // The context is read inside the span, so calls made from `thunk` nest under it.
  const call = (instrument: boolean) =>
    Effect.contextWith((context: Context.Context<never>) =>
      Effect.tryPromise({
        try: (signal) => withAmbient({ context, span: spanOf(context), signal, instrument }, thunk),
        catch: (cause) => new BackendError({ service, method, cause }),
      })
    );
  return Effect.contextWith((context: Context.Context<never>) => {
    if (!Context.get(context, Instrumented)) return call(false);
    return call(true).pipe(
      Effect.onExit((exit) =>
        Metric.update(
          backendCounter(service, method, Exit.isSuccess(exit) ? "ok" : Exit.hasInterrupts(exit) ? "interrupted" : "error"),
          1
        )
      ),
      Effect.withSpan(`${service}.${method}`, { attributes: { "jade.service": service, ...attributes } })
    );
  });
}

/** Thrown to a Promise caller when its call was interrupted (the command was cancelled) */
class CallInterrupted extends Error {
  constructor(what: string) {
    super(`${what} was cancelled`);
    this.name = "AbortError";
  }
}

/**
 * Run an Effect from Promise code inside the ambient Effect run, with the
 * ambient services, parent span and AbortSignal, and hand back the original
 * error on failure (so `instanceof GitError` checks keep working).
 */
export async function runAmbient<T>(effect: Effect.Effect<T, BackendError>, what: string): Promise<T> {
  const ambient = currentAmbient()!;
  const withParent = ambient.span ? effect.pipe(Effect.withParentSpan(ambient.span)) : effect;
  const exit = await Effect.runPromiseExitWith(ambient.context!)(withParent, { signal: ambient.signal });
  if (Exit.isSuccess(exit)) return exit.value;
  const failure = Cause.findErrorOption(exit.cause);
  if (Option.isSome(failure)) throw failure.value.cause;
  if (Cause.hasInterrupts(exit.cause)) throw new CallInterrupted(what);
  throw Cause.squash(exit.cause);
}

const INSTRUMENTED = Symbol.for("jade/instrumented");

/**
 * The same backend, with each async method traced and counted when called
 * inside an Effect run. Outside one (no ambient context) a call goes straight
 * to the original method, so tests and scripts that use a backend directly see
 * no difference; so does a call in a run with `Instrumented` off. Wrapping
 * twice is a no-op.
 */
export function instrumentBackend<T extends object>(service: string, backend: T): T {
  if ((backend as Record<symbol, unknown>)[INSTRUMENTED]) return backend;
  const wrapped: Record<string | symbol, unknown> = { [INSTRUMENTED]: true };
  for (const key of methodNames(backend)) {
    const fn = (backend as Record<string, unknown>)[key];
    if (typeof fn !== "function") continue;
    wrapped[key] = (...args: unknown[]) => {
      const call = () => fn.apply(backend, args) as Promise<unknown>;
      const ambient = currentAmbient();
      // Outside a run, or in an uninstrumented one: the plain call. A process
      // it spawns still finds the ambient AbortSignal.
      if (!ambient?.context || ambient.instrument === false) return call();
      return runAmbient(callBackend(service, key, call), `${service}.${key}`);
    };
  }
  return wrapped as T;
}

/** A backend's async methods as Effects (for `yield*` in Effect programs) */
export function liftBackend<T extends object>(service: string, backend: T): Lifted<T> {
  const lifted: Record<string, unknown> = {};
  for (const key of methodNames(backend)) {
    const fn = (backend as Record<string, unknown>)[key];
    if (typeof fn !== "function") continue;
    lifted[key] = (...args: unknown[]) =>
      callBackend(service, key, () => fn.apply(backend, args) as Promise<unknown>);
  }
  return lifted as Lifted<T>;
}

function methodNames(obj: object): string[] {
  const names = new Set<string>();
  for (let o: object | null = obj; o && o !== Object.prototype; o = Object.getPrototypeOf(o)) {
    for (const k of Object.getOwnPropertyNames(o)) if (k !== "constructor") names.add(k);
  }
  return [...names];
}

/**
 * A core (Promise) function as a traced Effect, `core.<name>`, whose throw is
 * a typed `BackendError`, for when the program handles the failure.
 */
export function attempt<T>(name: string, thunk: () => Promise<T>): Effect.Effect<T, BackendError> {
  return callBackend("core", name, thunk);
}

/**
 * A core (Promise) function as a traced Effect whose throw is a defect carrying
 * the original error: for calls whose failure the command never handled, so
 * it still surfaces exactly as before.
 */
export function attemptOrDie<T>(name: string, thunk: () => Promise<T>): Effect.Effect<T> {
  return orDieWithCause<T, never, never>(attempt(name, thunk));
}

/** A `BackendError` as a defect carrying the original error (as if the Promise call had thrown) */
export function orDieWithCause<A, E, R>(effect: Effect.Effect<A, E | BackendError, R>): Effect.Effect<A, E, R> {
  return effect.pipe(Effect.catchTag("BackendError", (e) => Effect.die((e as BackendError).cause))) as Effect.Effect<A, E, R>;
}
