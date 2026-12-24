import * as Data from "effect/Data";
import { GitError } from "../adapters/git/process.ts";
import { redactUrls } from "../core/redact.ts";

/**
 * jade's typed failures. Each is a `Data.TaggedError`: an Effect program names
 * what it can fail with in its type, and telemetry counts the `_tag`. (Data,
 * not Schema: these never cross a serialization boundary, and loading Schema
 * would cost every jade invocation ~20ms of startup.)
 *
 * Two kinds:
 * - A `CallError` is a call into Promise code (core/, adapters/) that threw.
 *   `callError` picks its tag, once, where the call becomes an Effect. `cause`
 *   is the error as thrown, which is what the user or a Promise caller sees in
 *   the end (runtime.ts), so a `GitError` stays a `GitError`.
 * - `HubNotFound` and `CommandFailed` are jade stopping on purpose, with a
 *   message for the user.
 *
 * Messages go through `redactUrls`: a git remote can carry a token. They are
 * never put in logs or exported spans (see observability.ts): only `_tag` is.
 */

interface Call {
  /** The service called (`git`, `fs`, ...), or `core` for a core function */
  readonly service: string;
  /** Its method or function; `<service>.<method>` is also the span's name */
  readonly method: string;
  /** What was thrown */
  readonly cause: unknown;
}

/** git exited non-zero, or couldn't be started (127) */
export class ProcessFailed extends Data.TaggedError("ProcessFailed")<
  Call & { readonly program: string; readonly exitCode: number }
> {
  override get message(): string {
    return errorMessage(this.cause);
  }
}

/**
 * The operating system refused a file operation (`EACCES`, `ENOENT`, `ENOSPC`...)
 * @public
 */
export class FileError extends Data.TaggedError("FileError")<Call & { readonly code: string }> {
  override get message(): string {
    return errorMessage(this.cause);
  }
}

/**
 * jade.json isn't valid JSON
 * @public
 */
export class ConfigError extends Data.TaggedError("ConfigError")<Call> {
  override get message(): string {
    return errorMessage(this.cause);
  }
}

/**
 * Any other failure of a call: core or an adapter gave up with a plain `Error`
 * @public
 */
export class BackendError extends Data.TaggedError("BackendError")<Call> {
  override get message(): string {
    return errorMessage(this.cause);
  }
}

/** A call into Promise code that failed, whichever way */
export type CallError = ProcessFailed | FileError | ConfigError | BackendError;

export function isCallError(error: unknown): error is CallError {
  return (
    error instanceof ProcessFailed ||
    error instanceof FileError ||
    error instanceof ConfigError ||
    error instanceof BackendError
  );
}

/** Errors only a mistake in the code throws */
const isBug = (error: unknown): error is Error =>
  error instanceof TypeError || error instanceof ReferenceError || error instanceof RangeError;

const callBugs = new WeakSet<object>();

/** Whether a defect is a bug that `callError` found in a call, as opposed to one in the program around it */
export const isCallBug = (defect: unknown): boolean =>
  typeof defect === "object" && defect !== null && callBugs.has(defect);

/**
 * The typed failure for what a call threw. A bug is thrown on unchanged, which
 * makes it a defect (`Effect.tryPromise` dies when its `catch` throws).
 */
export function callError(service: string, method: string, cause: unknown): CallError {
  if (isBug(cause)) {
    callBugs.add(cause);
    throw cause;
  }
  const call = { service, method, cause };
  if (cause instanceof GitError) return new ProcessFailed({ ...call, program: "git", exitCode: cause.exitCode });
  // jade.json is the only JSON that config and core code read without handling a parse error themselves.
  if (cause instanceof SyntaxError && (service === "config" || service === "core")) return new ConfigError(call);
  const code = cause instanceof Error ? (cause as NodeJS.ErrnoException).code : undefined;
  if (typeof code === "string" && /^E[A-Z0-9]+$/.test(code)) return new FileError({ ...call, code });
  return new BackendError(call);
}

/** Not in a hub, a clone, or a folder of clones (or no hub where one is needed) */
export class HubNotFound extends Data.TaggedError("HubNotFound")<{
  readonly message: string;
  /** As on `CommandFailed` */
  readonly raw?: boolean;
}> {}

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
export type JadeError = CallError | HubNotFound | CommandFailed;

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
