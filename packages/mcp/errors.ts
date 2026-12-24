import * as Data from "effect/Data";
import { type CallError, errorMessage } from "../cli/src/runtime/index.ts";

/** The request can't be served: unknown name, missing precondition, unsafe path. */
export class RequestError extends Data.TaggedError("RequestError")<{ readonly message: string }> {}

/** What a tool call can end with. Messages are redacted. */
export type ToolError = RequestError | CallError;

export function requestError(message: string): RequestError {
  return new RequestError({ message: errorMessage(message) });
}
