import * as Data from "effect/Data";
import { GitError } from "../cli/src/adapters/git-process.ts";
import { BackendError, errorMessage, HubNotFound, ProcessFailed } from "../cli/src/runtime/index.ts";

/**
 * Failures a tool call can end with. Messages are redacted when the error is
 * built, so spans and logs never see URL credentials either.
 */

/** The request can't be served: unknown name, missing precondition, unsafe path. */
export class RequestError extends Data.TaggedError("RequestError")<{ readonly message: string }> {}

class GitFailure extends Data.TaggedError("GitFailure")<{ readonly message: string; readonly exitCode: number }> {}

class OperationFailed extends Data.TaggedError("OperationFailed")<{ readonly message: string }> {}

export type ToolError = RequestError | GitFailure | OperationFailed;

export function requestError(message: string): RequestError {
  return new RequestError({ message: errorMessage(message) });
}

export function toToolError(cause: unknown): ToolError {
  if (cause instanceof RequestError || cause instanceof GitFailure || cause instanceof OperationFailed) return cause;
  if (cause instanceof BackendError) return toToolError(cause.cause);
  const message = errorMessage(cause);
  if (cause instanceof HubNotFound) return new RequestError({ message });
  if (cause instanceof GitError || (cause instanceof ProcessFailed && cause.program === "git")) {
    return new GitFailure({ message, exitCode: cause.exitCode });
  }
  return new OperationFailed({ message });
}
