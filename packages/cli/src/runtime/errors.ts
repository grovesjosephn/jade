import * as Data from "effect/Data";
import { redactUrls } from "../core/redact.ts";

/**
 * jade's typed failures. Each is a `Data.TaggedError`: an Effect program names
 * what it can fail with in its type, and callers branch on `_tag`
 * (`Effect.catchTag("BackendError", ...)`) instead of `instanceof` or message
 * matching. (Data, not Schema: these never cross a serialization boundary, and
 * loading Schema would cost every jade invocation ~20ms of startup.)
 *
 * Messages go through `redactUrls`: a git remote can carry a token, and these
 * messages reach the terminal and `--json` stderr. They are never put in logs
 * or exported spans (see observability.ts): only `_tag` is.
 */

/** A program jade ran exited non-zero (git, gh, herdr-tui, hc, tmux, Rex) */
export class ProcessFailed extends Data.TaggedError("ProcessFailed")<{
  /** The program, e.g. "git" */
  readonly program: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd?: string;
  readonly exitCode: number;
  readonly stderr: string;
}> {
  override get message(): string {
    return redactUrls(`${this.program} ${this.args.join(" ")} failed (${this.exitCode}): ${this.stderr.trim()}`);
  }
}

/**
 * A call into one of jade's backends (git, filesystem, config, herdr) threw.
 * `service` and `method` say which (`git.worktreeRemove`); `cause` is what was
 * thrown, kept so the boundary can hand the original error back to Promise
 * callers unchanged (a `GitError` stays a `GitError`).
 */
export class BackendError extends Data.TaggedError("BackendError")<{
  readonly service: string;
  readonly method: string;
  readonly cause: unknown;
}> {
  override get message(): string {
    const c = this.cause;
    return redactUrls(c instanceof Error ? c.message : String(c));
  }
}

/** Not in a hub, a clone, or a folder of clones (or no hub where one is needed) */
export class HubNotFound extends Data.TaggedError("HubNotFound")<{ readonly message: string }> {}

/**
 * jade.json is missing or unreadable
 *
 * @public
 */
export class ConfigError extends Data.TaggedError("ConfigError")<{ readonly hub: string; readonly message: string }> {}

/**
 * A refusal: the command stops, prints `message` (or `diagnostics`, rendered
 * like `ui.fail`) through adapters/ui.ts, and exits with `exitCode`. This is
 * what `cancel(...); process.exit(1)` becomes inside an Effect program: the
 * runtime prints it and exits only after spans, metrics and finalizers have run.
 */
export class CommandFailed extends Data.TaggedError("CommandFailed")<{
  readonly message: string;
  readonly exitCode?: number;
  /** nostics diagnostics (core/diagnostics.ts); printed instead of `message` when present */
  readonly diagnostics?: ReadonlyArray<unknown>;
  /** Printed after the diagnostics */
  readonly footer?: string;
  /**
   * Write `message` to stderr as-is instead of through `ui.cancel` (for
   * commands whose refusals were always plain `console.error` lines, like
   * `jade status`)
   */
  readonly raw?: boolean;
  /** Print nothing, only exit (the command already reported, e.g. `jade doctor` with problems left) */
  readonly silent?: boolean;
}> {}

/** Every failure jade's Effect programs declare */
export type JadeError = ProcessFailed | BackendError | HubNotFound | ConfigError | CommandFailed;

/** The text of anything thrown or failed, URLs redacted */
export function errorMessage(error: unknown): string {
  if (error instanceof Error) return redactUrls(error.message);
  return redactUrls(String(error));
}

/**
 * `CommandFailed` with exit code 0: the command chose to stop (a dismissed
 * prompt, tmux exiting 0). Spans, metrics and logs count it as ok.
 */
export const isCleanStop = (error: unknown): error is CommandFailed =>
  error instanceof CommandFailed && error.exitCode === 0;
