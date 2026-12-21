/**
 * The one place the MCP server builds an Effect runtime and runs effects. Logs
 * and tracing come from the CLI's shared layer, which keeps off stdout (it
 * carries JSON-RPC) and writes nothing unless the environment asks.
 */
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import type * as Scope from "effect/Scope";
import { redactUrls } from "../cli/src/core/redact.ts";
import { observabilityLayer } from "../cli/src/runtime/index.ts";
import { type ToolError, toToolError } from "./errors.ts";

export function makeRuntime<R>(layer: Layer.Layer<R>) {
  return ManagedRuntime.make(Layer.provideMerge(layer, observabilityLayer()));
}

export interface ToolRequest {
  signal: AbortSignal;
  requestId: string | number;
}

function failure(message: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text: redactUrls(message) }] };
}

/** Every string in a result is redacted, in the text and the structured copy. */
function success(value: object): CallToolResult {
  const text = JSON.stringify(value, (_, item) => typeof item === "string" ? redactUrls(item) : item);
  return { structuredContent: JSON.parse(text), content: [{ type: "text", text }] };
}

/** Run one tool call in its own scope and span. Never rejects. */
export async function runTool<R>(
  runtime: ManagedRuntime.ManagedRuntime<R, never>,
  tool: string,
  operation: Effect.Effect<object, ToolError, R | Scope.Scope>,
  request: ToolRequest,
): Promise<CallToolResult> {
  // An effect starts before it observes the signal, so check first: a request
  // that was cancelled must not begin.
  if (request.signal.aborted) return failure("Request cancelled");
  const program = operation.pipe(
    Effect.map(success),
    Effect.scoped,
    Effect.catchDefect((defect) => Effect.fail(toToolError(defect))),
    Effect.withSpan(`jade.mcp/${tool}`, {
      // Not the request id: it's a client-chosen string, so it stays out of telemetry.
      attributes: { "mcp.tool": tool },
    }),
  );
  const exit = await runtime.runPromiseExit(program, { signal: request.signal });
  if (Exit.isSuccess(exit)) return exit.value;
  if (Cause.hasInterruptsOnly(exit.cause)) {
    return failure(request.signal.aborted ? "Request cancelled" : "Jade MCP server is shutting down");
  }
  const error = Cause.squash(exit.cause);
  return failure(error instanceof Error ? error.message : String(error));
}
