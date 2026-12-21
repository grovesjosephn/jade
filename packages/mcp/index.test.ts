import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

test("stdio discovery reads the configured hub and rejects path overrides", async () => {
  const hub = await mkdtemp(join(tmpdir(), "jade-mcp-"));
  const client = new Client({ name: "test", version: "1" });
  try {
    await mkdir(join(hub, ".bare", "api"), { recursive: true });
    const cwd = join(hub, "workspace", "feature");
    await mkdir(cwd, { recursive: true });
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [join(import.meta.dir, "index.ts"), cwd],
    }));
    const name = "jade_context";
    expect((await client.listTools()).tools).toContainEqual(
      expect.objectContaining({ name, annotations: expect.objectContaining({ readOnlyHint: true }) }),
    );
    const result = await client.callTool({ name, arguments: {} });
    const [block] = result.content as { text: string }[];
    expect(JSON.parse(block!.text)).toMatchObject({
      stage: "hub", workspace: "feature", apps: ["api"], workspaces: ["feature"],
    });
    expect((await client.callTool({ name, arguments: { path: "/" } })).isError).toBe(true);
  } finally {
    await client.close();
    await rm(hub, { recursive: true, force: true });
  }
});

function git(cwd: string, ...args: string[]) {
  const result = Bun.spawnSync(["git", ...args], {
    cwd, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" },
  });
  if (!result.success) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
}

test("stdio tools create and extend a workspace, inspect it and preview repairs", async () => {
  const hub = await mkdtemp(join(tmpdir(), "jade-mcp-"));
  const client = new Client({ name: "test", version: "1" });
  const call = (name: string, args: Record<string, unknown> = {}) =>
    client.callTool({ name, arguments: args });
  async function read(name: string, args?: Record<string, unknown>) {
    const result = await call(name, args);
    const [block] = result.content as { text: string }[];
    if (result.isError) throw new Error(block!.text);
    const value = JSON.parse(block!.text);
    expect(result.structuredContent).toEqual(value);
    return value;
  }
  try {
    git(hub, "init", "-b", "main", "seed");
    git(join(hub, "seed"), "-c", "user.name=test", "-c", "user.email=test@example.org",
      "commit", "--allow-empty", "-m", "initial");
    for (const app of ["api", "web"]) {
      git(hub, "clone", "--bare", "seed", `.bare/${app}`);
      git(hub, `--git-dir=.bare/${app}`, "worktree", "add", `main/${app}`, "main");
    }
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [join(import.meta.dir, "index.ts"), hub],
      env: { GIT_CONFIG_GLOBAL: "/dev/null" },
    }));
    const { tools } = await client.listTools();
    for (const name of ["jade_context", "jade_list", "jade_status", "jade_doctor", "jade_new"]) {
      expect(tools.find(tool => tool.name === name)?.annotations?.readOnlyHint).toBe(name !== "jade_new");
      expect((await call(name, { path: "/" })).isError).toBe(true);
    }

    const name = "feature";
    const path = join(hub, "workspace", name);
    for (const args of [{ name }, { name, apps: [] }, { name, apps: ["api", "unknown"] },
      { name: "../escape", apps: ["api"] }, { name, apps: ["../seed"] }]) {
      expect((await call("jade_new", args)).isError).toBe(true);
    }
    expect((await read("jade_context")).workspaces).toEqual(["main"]);
    expect(await read("jade_new", { name, apps: ["api"] })).toMatchObject({ name, path, apps: ["api"] });
    const api = join(path, "api");
    expect(git(api, "branch", "--show-current")).toBe(name);
    expect(await Bun.file(join(path, "web", ".git")).exists()).toBe(false);
    for (const apps of [[], ["../api"], "api"]) {
      expect((await call("jade_list", { apps })).isError).toBe(true);
    }
    expect((await read("jade_list", { apps: ["unknown"] })).targets).toEqual([]);
    await Bun.write(join(hub, "main", "web", "dirty.txt"), "changed");
    const filtered = await read("jade_list", { apps: ["api"] });
    expect(filtered.targets).toMatchObject([
      { name: "main", dirty: false, apps: [{ name: "api" }] },
      { name, dirty: false, apps: [{ name: "api" }] },
    ]);
    expect((await read("jade_list", { apps: ["web"] })).targets).toMatchObject([
      { name: "main", dirty: true, apps: [{ name: "web" }] },
    ]);
    expect((await read("jade_list", { apps: ["api", "web"] })).targets).toEqual((await read("jade_list")).targets);

    expect(await read("jade_new", { name, apps: ["api", "web"] })).toMatchObject({
      apps: ["web"], present: ["api"], failed: [],
    });
    expect(git(join(path, "web"), "branch", "--show-current")).toBe(name);
    expect((await read("jade_list", { apps: ["web"] })).targets).toContainEqual(expect.objectContaining({ name }));
    expect(await read("jade_status", { summary: true })).toMatchObject({ view: "hub" });
    expect(await read("jade_status", { name })).toMatchObject({ workspace: name });
    expect((await call("jade_status", { name: "absent" })).isError).toBe(true);

    git(api, "checkout", "--detach");
    expect((await call("jade_doctor", { name, dryRun: false })).isError).toBe(true);
    const report = await read("jade_doctor", { name });
    expect(report.dryRun).toBe(true);
    expect(report.entries).toContainEqual(expect.objectContaining({
      app: "api", kind: "detached-head", outcome: expect.objectContaining({ status: "would-fix" }),
    }));
    expect(git(api, "branch", "--show-current")).toBe("");
  } finally {
    await client.close();
    await rm(hub, { recursive: true, force: true });
  }
}, 20000);
