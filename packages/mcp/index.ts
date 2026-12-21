import { realpath, stat } from "node:fs/promises";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import * as Effect from "effect/Effect";
import { z } from "zod";
import { isUsableName } from "../cli/src/core/layout.ts";
import type { ToolError } from "./errors.ts";
import { makeRuntime, runTool, type ToolRequest } from "./runtime.ts";
import { Jade } from "./service.ts";

const directory = await realpath(process.argv[2] ?? process.cwd());
if (!(await stat(directory)).isDirectory()) throw new Error("Expected a directory");

const runtime = makeRuntime(Jade.layer(directory));
const server = new McpServer({ name: "jade", version: "0.1.0" });
const readOnly = { readOnlyHint: true, openWorldHint: false };
const nameSchema = z.string().refine(isUsableName, "Invalid Jade name");

function respond(
  tool: string,
  extra: ToolRequest,
  operation: (jade: Jade["Service"]) => Effect.Effect<object, ToolError>,
) {
  return runTool(runtime, tool, Effect.flatMap(Jade, operation), extra);
}

server.registerTool("jade_context", {
  description: "Discover Jade's current stage, repositories and workspaces for the configured directory.",
  inputSchema: z.strictObject({}),
  annotations: readOnly,
}, (_, extra) => respond("jade_context", extra, (jade) => jade.context));

server.registerTool("jade_list", {
  description: "List navigation targets, including unmanaged worktrees, branches and dirty state. Optionally filter by app names.",
  inputSchema: z.strictObject({ apps: z.array(nameSchema).min(1).optional() }),
  annotations: readOnly,
}, ({ apps }, extra) => respond("jade_list", extra, (jade) => jade.list(apps)));

server.registerTool("jade_status", {
  description: "Inspect a named or current workspace. Use summary for a hub overview.",
  inputSchema: z.strictObject({ name: nameSchema.optional(), summary: z.boolean().optional() }),
  annotations: readOnly,
}, ({ name, summary }, extra) => respond("jade_status", extra, (jade) => jade.status(name, summary)));

server.registerTool("jade_doctor", {
  description: "Preview workspace repairs without changing anything. With adopt, also preview recording a partial workspace's apps as its subset (jade_doctor_adopt applies it).",
  inputSchema: z.strictObject({ name: nameSchema.optional(), adopt: z.boolean().optional() }),
  annotations: readOnly,
}, ({ name, adopt }, extra) => respond("jade_doctor", extra, (jade) => jade.doctor(name, adopt)));

server.registerTool("jade_doctor_adopt", {
  description: "Record the apps an older partial workspace holds as its intended subset, so the others stop being reported missing. Writes only the workspace's .jade-group.json, never over an existing one, and applies no other repair. Preview with jade_doctor and adopt first.",
  inputSchema: z.strictObject({ name: nameSchema, confirm: z.literal(true) }),
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
}, ({ name }, extra) => respond("jade_doctor_adopt", extra, (jade) => jade.adopt(name)));

server.registerTool("jade_new", {
  description: "Create or extend a workspace with explicit apps. Creates Git worktrees and branches and may copy .env files.",
  inputSchema: z.strictObject({ name: nameSchema, apps: z.array(nameSchema).min(1) }),
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
}, ({ name, apps }, extra) => respond("jade_new", extra, (jade) => jade.newWorkspace(name, [...new Set(apps)])));

// Closing the server aborts open requests; disposing the runtime then waits for
// them, including a write that is still running. The process exits once
// nothing is left to do. A second signal kills it.
let closing: Promise<void> | undefined;
function shutdown() {
  closing ??= (async () => {
    await server.close();
    await runtime.dispose();
    process.stdin.destroy();
  })().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
process.stdin.once("end", shutdown);
process.stdin.once("close", shutdown);
process.stdout.on("error", shutdown);

await server.connect(new StdioServerTransport());
