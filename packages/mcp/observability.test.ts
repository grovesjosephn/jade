import { expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Metric from "effect/Metric";
import { runProcess } from "../cli/src/adapters/process.ts";
import { fromPromise } from "../cli/src/runtime/index.ts";
import { requestError } from "./errors.ts";
import { makeRuntime, runTool } from "./runtime.ts";
import { Jade } from "./service.ts";

test("a tool call is measured like a command, under its own name", async () => {
  const runtime = makeRuntime(Jade.layer("/nowhere"));
  const request = { signal: new AbortController().signal, requestId: 1 };
  const command = "mcp measured_tool";
  await runTool(runtime, "measured_tool", fromPromise(() => runProcess("true", [])), request);
  await runTool(runtime, "measured_tool", Effect.fail(requestError("no")), request);
  await runtime.dispose();

  const mine = (await Effect.runPromise(Metric.snapshot)).filter((m) => m.attributes?.command === command);
  const labels = mine.map((m) => [m.id, m.attributes]);
  expect(labels).toHaveLength(4);
  expect(labels).toContainEqual(["jade_command_duration_ms", { command, outcome: "ok" }]);
  expect(labels).toContainEqual(["jade_command_duration_ms", { command, outcome: "failed" }]);
  expect(labels).toContainEqual(["jade_process_total", { command, program: "other", subcommand: "other", outcome: "ok" }]);
  expect(labels).toContainEqual(["jade_error_total", { command, tag: "RequestError" }]);
});
