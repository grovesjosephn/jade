import { AsyncLocalStorage } from "node:async_hooks";
import type * as Context from "effect/Context";
import type * as Tracer from "effect/Tracer";

/**
 * What a Promise-based adapter needs from the Effect run it's called from.
 *
 * Most of jade's adapters and core functions are plain async functions that
 * take a backend (GitBackend, FileSystemBackend...). They can't `yield*` a
 * span or see a fiber being interrupted. When the runtime calls into one, it
 * records here:
 *
 * - `signal`: aborted when the calling fiber is interrupted (Ctrl-C, SIGTERM,
 *   an MCP request cancelled). `runProcess` passes it to `Bun.spawn`, so the
 *   child git/gh/hc process is killed instead of left running.
 * - `span`: the span the call belongs to, so an instrumented backend method
 *   called from deep inside Promise code still opens its span under the
 *   command's (`jade list` → `git.worktreeList` → `process git`).
 * - `context`: the services (tracer, logger, metrics) to run that span with,
 *   and the app and workspace being worked on (run-context.ts).
 * - `instrument`: false when nothing can observe spans or metrics (a CLI run
 *   with logging and OTLP off): backends and `runProcess` then skip their
 *   per-call span and count and only pass `signal` down.
 *
 * Outside any Effect run (tests calling a backend directly, scripts) there is
 * no ambient value, and every adapter behaves exactly as before.
 */
export interface Ambient {
  readonly signal?: AbortSignal;
  readonly span?: Tracer.AnySpan;
  readonly context?: Context.Context<never>;
  /** false: no per-call spans or metrics (see `Instrumented`) */
  readonly instrument?: boolean;
}

const storage = new AsyncLocalStorage<Ambient>();

export function currentAmbient(): Ambient | undefined {
  return storage.getStore();
}

export function withAmbient<T>(ambient: Ambient, fn: () => T): T {
  return storage.run(ambient, fn);
}
