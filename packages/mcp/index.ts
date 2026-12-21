import { realpath, stat } from "node:fs/promises";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { resolveContext } from "../cli/src/core/context.ts";
import { isUsableName, listBareRepos, listWorktreeDirs } from "../cli/src/core/layout.ts";
import { redactUrls } from "../cli/src/core/redact.ts";
import { doctor, list, status } from "./reports.ts";
import { newWorkspace } from "./new.ts";

const directory = await realpath(process.argv[2] ?? process.cwd());
if (!(await stat(directory)).isDirectory()) throw new Error("Expected a directory");

const server = new McpServer({ name: "jade", version: "0.1.0" });
const readOnly = { readOnlyHint: true, openWorldHint: false };
const nameSchema = z.string().refine(isUsableName, "Invalid Jade name");

async function respond(run: () => Promise<object>) {
  try {
    const text = JSON.stringify(await run(), (_, value) => typeof value === "string" ? redactUrls(value) : value);
    return { structuredContent: JSON.parse(text), content: [{ type: "text" as const, text }] };
  } catch (error) {
    const text = redactUrls(error instanceof Error ? error.message : String(error));
    return { isError: true, content: [{ type: "text" as const, text }] };
  }
}

server.registerTool("jade_context", {
  description: "Discover Jade's current stage, repositories and workspaces for the configured directory.",
  inputSchema: z.strictObject({}),
  annotations: readOnly,
}, () => respond(async () => {
  const context = await resolveContext(directory);
  if (context.stage !== "hub") return context;
  return { ...context, apps: await listBareRepos(context.hub), workspaces: await listWorktreeDirs(context.hub) };
}));

server.registerTool("jade_list", {
  description: "List navigation targets, including unmanaged worktrees, branches and dirty state. Optionally filter by app names.",
  inputSchema: z.strictObject({ apps: z.array(nameSchema).min(1).optional() }),
  annotations: readOnly,
}, ({ apps }) => respond(() => list(directory, apps)));

server.registerTool("jade_status", {
  description: "Inspect a named or current workspace. Use summary for a hub overview.",
  inputSchema: z.strictObject({ name: nameSchema.optional(), summary: z.boolean().optional() }),
  annotations: readOnly,
}, ({ name, summary }) => respond(() => status(directory, name, summary)));

server.registerTool("jade_doctor", {
  description: "Diagnose a named or current workspace, or the whole hub. Dry run only.",
  inputSchema: z.strictObject({ name: nameSchema.optional() }),
  annotations: readOnly,
}, ({ name }) => respond(() => doctor(directory, name)));

// Serialize mutations so simultaneous extensions don't overwrite each other's metadata.
let pending = Promise.resolve();
server.registerTool("jade_new", {
  description: "Create or extend a workspace with explicit apps. Creates Git worktrees and branches and may copy .env files.",
  inputSchema: z.strictObject({ name: nameSchema, apps: z.array(nameSchema).min(1) }),
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
}, ({ name, apps }) => {
  const result = pending.then(() => respond(() => newWorkspace(directory, name, [...new Set(apps)])));
  pending = result.then(() => {});
  return result;
});

await server.connect(new StdioServerTransport());
