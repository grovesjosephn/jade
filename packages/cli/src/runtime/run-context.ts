import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { currentAmbient, withAmbient } from "./ambient.ts";

/**
 * What the running code is working on, carried in the Effect context so it
 * reaches every span and log line below it without being passed around:
 *
 * - `CurrentWork`: the app and workspace. Set it with `withWork` (Effects) or
 *   `inWork` (Promise code, such as core functions). Backend and process spans
 *   get `jade.app` / `jade.workspace`, log lines get `app` / `workspace`.
 *   Names only: never a path, URL or branch. Never a metric label either,
 *   since every hub has its own names.
 * - `CurrentRun`: the command, and a tally of the programs it ran, for the
 *   `command` metric label and the "command finished" log line.
 *
 * The Promise side needs no store of its own: the ambient value (ambient.ts)
 * holds the Effect context, so `inWork` swaps in a copy with the new work for
 * the length of one call. Parallel calls each see their own.
 */

export interface Work {
  readonly app?: string;
  readonly workspace?: string;
}

const CurrentWork = Context.Reference<Work>("jade/CurrentWork", { defaultValue: () => ({}) });

/** `inner` over `outer`: setting the app keeps the workspace already set */
function merge(outer: Work, inner: Work): Work {
  return { app: inner.app ?? outer.app, workspace: inner.workspace ?? outer.workspace };
}

/** Say which app and/or workspace an Effect works on: `git.fetch(repo).pipe(withWork({ app }))` */
export function withWork(work: Work) {
  return <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.updateService(effect, CurrentWork, (outer) => merge(outer, work));
}

/**
 * The same for Promise code: `await inWork({ app }, () => git.status(path))`.
 * Outside an Effect run, or with instrumentation off, it only calls `fn`.
 */
export function inWork<T>(work: Work, fn: () => T): T {
  const ambient = currentAmbient();
  if (!ambient?.context || ambient.instrument === false) return fn();
  const outer = Context.get(ambient.context, CurrentWork);
  return withAmbient({ ...ambient, context: Context.add(ambient.context, CurrentWork, merge(outer, work)) }, fn);
}

/** jade's app and workspace names have no separators; anything else (a path, a URL) isn't recorded */
const isName = (name: string | undefined): name is string => !!name && !/[\\/:]/.test(name);

/** The current app and workspace, under `prefix` ("jade." for spans, "" for logs) */
export function workAttributes(context: Context.Context<never>, prefix: "jade." | ""): Record<string, string> {
  return names(Context.get(context, CurrentWork), prefix);
}

/**
 * Attributes for a span a command names itself. Always use this rather than
 * writing `jade.app` or `jade.workspace` by hand, and only once the name is
 * known to be real: a mistyped argument can be anything, even a token.
 */
export const spanNames = (work: Work): Record<string, string> => names(work, "jade.");

function names({ app, workspace }: Work, prefix: "jade." | ""): Record<string, string> {
  const out: Record<string, string> = {};
  if (isName(app)) out[`${prefix}app`] = app;
  if (isName(workspace)) out[`${prefix}workspace`] = workspace;
  return out;
}

/** One command (or MCP tool call), and what it has run so far */
export interface RunTally {
  readonly command: string;
  processes: number;
  /** Programs that exited non-zero when the caller hadn't said they might, or couldn't start */
  unexpected: number;
  /** Total process time; more than the wall time when programs ran in parallel */
  processMs: number;
}

/** Undefined for a bare `runJade` program, which has no command name */
export const CurrentRun = Context.Reference<RunTally | undefined>("jade/CurrentRun", {
  defaultValue: () => undefined,
});
