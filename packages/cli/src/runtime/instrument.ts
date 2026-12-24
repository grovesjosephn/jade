import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Tracer from "effect/Tracer";
import { currentAmbient, withAmbient } from "./ambient.ts";
import { type CallError, callError, isCallBug, isCallError } from "./errors.ts";
import { metrics } from "./observability.ts";
import { workAttributes } from "./run-context.ts";

/**
 * Bridges jade's Promise code (core/, adapters/) and the Effect runtime, both
 * ways. docs/decisions/0003-effect-boundaries.md says why it's built like this.
 *
 * - `callPromise` runs one call as an Effect: a span named
 *   `<service>.<method>`, a `jade_backend_call_total` count, interruption
 *   passed down as an AbortSignal, and a thrown error turned into a typed
 *   `CallError` (with the original kept as `cause`). `liftBackend` (a service's
 *   methods) and `core` (services.ts) are both made of it.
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

/** The async methods of a backend, as Effects that fail with a `CallError` */
export type Lifted<T> = {
  readonly [K in keyof T]: T[K] extends (...args: infer A) => Promise<infer R>
    ? (...args: A) => Effect.Effect<R, CallError>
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

/** Run `thunk` with this Effect's services, span and AbortSignal; no span or count of its own */
const callAmbient = <T>(service: string, method: string, thunk: () => Promise<T>, instrument: boolean) =>
  Effect.contextWith((context: Context.Context<never>) =>
    Effect.tryPromise({
      try: (signal) => withAmbient({ context, span: spanOf(context), signal, instrument }, thunk),
      catch: (cause) => callError(service, method, cause),
    })
  );

/**
 * Run `thunk` (a call into Promise code) as an interruptible Effect whose
 * throw is a `CallError`; traced and counted unless `Instrumented` is off.
 */
export function callPromise<T>(service: string, method: string, thunk: () => Promise<T>): Effect.Effect<T, CallError> {
  return Effect.contextWith((context: Context.Context<never>) => {
    if (!Context.get(context, Instrumented)) return callAmbient(service, method, thunk, false);
    // The context is read again inside the span, so calls made from `thunk` nest under it.
    return callAmbient(service, method, thunk, true).pipe(
      Effect.onExit((exit) =>
        Metric.update(
          backendCounter(service, method, Exit.isSuccess(exit) ? "ok" : Exit.hasInterrupts(exit) ? "interrupted" : "error"),
          1
        )
      ),
      Effect.withSpan(`${service}.${method}`, { attributes: { "jade.service": service, ...workAttributes(context, "jade.") } })
    );
  });
}

/**
 * Run a whole Promise-based body inside the runtime: its git and other child
 * processes are traced under the current span and killed on interruption. It
 * fails like `core` does, but has no span of its own.
 */
export function fromPromise<A>(body: () => Promise<A>): Effect.Effect<A, CallError> {
  return Effect.contextWith((context: Context.Context<never>) =>
    callAmbient("core", "fromPromise", body, Context.get(context, Instrumented))
  );
}

/** What the call that ended with `cause` threw, if a call is what ended it */
function thrownByCall(cause: Cause.Cause<unknown>): { readonly thrown: unknown } | undefined {
  const failure = Cause.findErrorOption(cause);
  if (Option.isSome(failure)) return isCallError(failure.value) ? { thrown: failure.value.cause } : undefined;
  const defect = Cause.findDefect(cause);
  return Result.isSuccess(defect) && isCallBug(defect.success) ? { thrown: defect.success } : undefined;
}

/**
 * Handle a failed call, given what it threw. A bug inside the call counts: a
 * handler that rolls back, carries on with the next app or says what failed
 * has to do so whatever went wrong. A defect that isn't a call's isn't
 * handled, nor are other typed failures.
 */
export const catchCall =
  <B, E2, R2>(handle: (thrown: unknown) => Effect.Effect<B, E2, R2>) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A | B, Exclude<E, CallError> | E2, R | R2> =>
    Effect.catchCause(effect, (cause): Effect.Effect<B, Exclude<E, CallError> | E2, R2> => {
      const failed = thrownByCall(cause);
      return failed ? handle(failed.thrown) : Effect.failCause(cause as Cause.Cause<Exclude<E, CallError>>);
    });

/** A failed call as the refusal it means here: `git.checkout(...).pipe(mapCallError((thrown) => new CommandFailed(...)))` */
export const mapCallError = <E2>(to: (thrown: unknown) => E2) => catchCall((thrown) => Effect.fail(to(thrown)));

/** A call's outcome as a value: `Result.isFailure(r)` has what it threw as `r.failure` */
export const callResult = <A, E, R>(
  effect: Effect.Effect<A, E, R>
): Effect.Effect<Result.Result<A, unknown>, Exclude<E, CallError>, R> =>
  effect.pipe(
    Effect.map((value): Result.Result<A, unknown> => Result.succeed(value)),
    catchCall((thrown) => Effect.succeed(Result.fail(thrown)))
  );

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
export async function runAmbient<T>(effect: Effect.Effect<T, CallError>, what: string): Promise<T> {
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
      return runAmbient(callPromise(service, key, call), `${service}.${key}`);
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
      callPromise(service, key, () => fn.apply(backend, args) as Promise<unknown>);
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
