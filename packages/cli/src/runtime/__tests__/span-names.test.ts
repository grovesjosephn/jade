import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { status } from "../../../../mcp/reports.ts";
import { statusReportEffect } from "../../commands/status.ts";
import { makeUpdateCommand } from "../../commands/update.ts";
import { workspaceNewEffect } from "../../commands/workspace/new.ts";
import { workspaceRemoveEffect } from "../../commands/workspace/remove.ts";
import { createHubFixture, type HubFixture } from "../../test/hub-fixture.ts";
import { runJadeExit } from "../runtime.ts";
import { core } from "../services.ts";

interface Span {
  name: string;
  attributes: { key: string; value: { stringValue?: string } }[];
}

let hub: HubFixture;
let server: ReturnType<typeof Bun.serve>;
let bodies: string[] = [];

beforeAll(async () => {
  hub = await createHubFixture(["alpha", "beta"]);
  await mkdir(hub.appPath("feat", "alpha"), { recursive: true });
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const body = await req.text();
      if (new URL(req.url).pathname === "/v1/traces") bodies.push(body);
      return new Response("{}");
    },
  });
});
afterAll(async () => {
  server.stop(true);
  await hub.tempDir.cleanup();
});

/** The spans an OTLP collector gets while `run` runs */
async function exported(run: (endpoint: string) => Promise<unknown>): Promise<Span[]> {
  bodies = [];
  await run(`http://127.0.0.1:${server.port}`);
  return bodies.flatMap((b) =>
    JSON.parse(b).resourceSpans.flatMap((r: any) => r.scopeSpans.flatMap((s: any) => s.spans as Span[]))
  );
}
const attribute = (span: Span, key: string) => span.attributes.find((a) => a.key === key)?.value.stringValue;

const programs = {
  status: (name: string) => statusReportEffect({ name, hub: hub.root }, true),
  new: (name: string) => workspaceNewEffect({ name, all: true, hub: hub.root }),
  remove: (name: string) => workspaceRemoveEffect({ name, hub: hub.root }),
  "MCP status": (name: string) => core("status", (b) => status({ ...b, cwd: hub.root }, name)),
};
const runProgram = (command: keyof typeof programs, name: string) =>
  exported((endpoint) =>
    runJadeExit(programs[command](name) as ReturnType<typeof programs.status>, {
      backends: { git: hub.mock.git },
      env: { JADE_OTLP_ENDPOINT: endpoint },
    })
  );

test.each([
  ["status", "/home/me/secret-dir"],
  ["new", "/home/me/secret-dir"],
  ["remove", "/home/me/secret-dir"],
  ["remove", "ghp_secret"],
  ["status", "ghp_secret"],
  ["MCP status", "ghp_secret"],
] as const)("%s doesn't export %s, which isn't a workspace", async (command, name) => {
  const spans = await runProgram(command, name);
  expect(spans.length).toBeGreaterThan(0);
  expect(JSON.stringify(spans)).not.toContain("secret");
});

test("nor does status export a path that exists", async () => {
  const spans = await runProgram("status", hub.tempDir.path);
  expect(spans.length).toBeGreaterThan(0);
  expect(spans.filter((s) => attribute(s, "jade.workspace"))).toEqual([]);
});

test("a real workspace is named", async () => {
  const report = (await runProgram("status", "feat")).find((s) => s.name === "jade.status.report")!;
  expect(attribute(report, "jade.workspace")).toBe("feat");
  const spans = await runProgram("remove", "feat");
  for (const name of ["jade.workspace.remove", "git.worktreeRemove"]) {
    expect(attribute(spans.find((s) => s.name === name)!, "jade.workspace")).toBe("feat");
  }
});

test("jade update says which app and workspace each git call is for", async () => {
  const before = process.env.JADE_OTLP_ENDPOINT;
  const spans = await exported(async (endpoint) => {
    process.env.JADE_OTLP_ENDPOINT = endpoint;
    try {
      await makeUpdateCommand(hub.mock.git).run!({ args: { hub: hub.root } } as any);
    } finally {
      if (before === undefined) delete process.env.JADE_OTLP_ENDPOINT;
      else process.env.JADE_OTLP_ENDPOINT = before;
    }
  });
  for (const call of ["git.hasOrigin", "git.pullFF"]) {
    expect(
      spans.filter((s) => s.name === call).map((s) => [attribute(s, "jade.app"), attribute(s, "jade.workspace")]).sort()
    ).toEqual([["alpha", "main"], ["beta", "main"]]);
  }
});
