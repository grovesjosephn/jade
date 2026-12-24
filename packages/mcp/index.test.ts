import { expect, test } from "bun:test";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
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
    const writes = ["jade_new", "jade_doctor_adopt"];
    expect(tools.map((tool) => tool.name).sort()).toEqual(
      ["jade_context", "jade_doctor", "jade_doctor_adopt", "jade_list", "jade_new", "jade_status"]);
    for (const { name, annotations } of tools) {
      expect(annotations).toMatchObject({ readOnlyHint: !writes.includes(name), openWorldHint: false });
      if (writes.includes(name)) expect(annotations?.destructiveHint).toBe(false);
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

/** The environment for a server under test, without the developer's telemetry settings. */
function serverEnv(extra: Record<string, string> = {}) {
  const env: Record<string, string> = { ...process.env as Record<string, string>, GIT_CONFIG_GLOBAL: "/dev/null" };
  for (const key of ["JADE_LOG_LEVEL", "JADE_OTLP_ENDPOINT", "OTEL_EXPORTER_OTLP_ENDPOINT"]) delete env[key];
  return { ...env, ...extra };
}

async function makeHub() {
  const hub = await mkdtemp(join(tmpdir(), "jade-mcp-"));
  git(hub, "init", "-b", "main", "seed");
  git(join(hub, "seed"), "-c", "user.name=test", "-c", "user.email=test@example.org",
    "commit", "--allow-empty", "-m", "initial");
  for (const app of ["api", "web"]) git(hub, "clone", "--bare", "seed", `.bare/${app}`);
  return hub;
}

async function connect(hub: string, env: Record<string, string> = {}) {
  const client = new Client({ name: "test", version: "1" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(import.meta.dir, "index.ts"), hub],
    env: { GIT_CONFIG_GLOBAL: "/dev/null", ...env },
    stderr: "pipe",
  });
  let logged = "";
  transport.stderr!.on("data", (chunk) => (logged += chunk));
  await client.connect(transport);
  return { client, transport, logs: () => logged };
}

async function until(path: string) {
  while (!(await Bun.file(path).exists())) await Bun.sleep(20);
}

/** Make `git worktree add` for an app wait until the returned `release` is called. */
async function holdCheckout(hub: string, app: string) {
  const started = join(hub, "started");
  const released = join(hub, "released");
  const hook = join(hub, ".bare", app, "hooks", "post-checkout");
  await Bun.write(hook, `#!/bin/sh\ntouch '${started}'\nwhile [ -d '${hub}' ] && [ ! -f '${released}' ]; do sleep 0.02; done\n`);
  await chmod(hook, 0o755);
  return { started: () => until(started), release: () => Bun.write(released, "") };
}

test("stdio results redact URL credentials in text and structured content", async () => {
  const hub = await makeHub();
  await Bun.write(join(hub, "jade.json"), JSON.stringify({ orgUrl: "https://me:token@example.org/org" }));
  const { client } = await connect(hub);
  try {
    const result = await client.callTool({ name: "jade_status", arguments: { summary: true } });
    expect(result.structuredContent).toMatchObject({ orgUrl: "https://***@example.org/org" });
    expect(JSON.stringify(result)).not.toContain("token");
  } finally {
    await client.close();
    await rm(hub, { recursive: true, force: true });
  }
});

test("stdio concurrent writes to one workspace keep both apps", async () => {
  const hub = await makeHub();
  const { client } = await connect(hub);
  try {
    const results = await Promise.all(["api", "web"].map((app) =>
      client.callTool({ name: "jade_new", arguments: { name: "both", apps: [app] } })));
    expect(results.map((r) => r.isError)).toEqual([undefined, undefined]);
    const meta = await Bun.file(join(hub, "workspace", "both", ".jade-group.json")).text();
    expect(meta).toContain("api");
    expect(meta).toContain("web");
  } finally {
    await client.close();
    await rm(hub, { recursive: true, force: true });
  }
}, 20000);

test("stdio cancellation leaves a started write to finish", async () => {
  const hub = await makeHub();
  const checkout = await holdCheckout(hub, "api");
  const { client } = await connect(hub);
  try {
    const controller = new AbortController();
    const first = client.callTool({ name: "jade_new", arguments: { name: "kept", apps: ["api"] } },
      undefined, { signal: controller.signal }).catch(() => "cancelled");
    await checkout.started();
    controller.abort();
    expect(await first).toBe("cancelled");
    const second = client.callTool({ name: "jade_new", arguments: { name: "kept", apps: ["web"] } });
    await checkout.release();
    expect((await second).structuredContent).toMatchObject({ apps: ["web"] });
    const meta = await Bun.file(join(hub, "workspace", "kept", ".jade-group.json")).text();
    expect(meta).toContain("api");
  } finally {
    await client.close();
    await rm(hub, { recursive: true, force: true });
  }
}, 20000);

test("stdio logging goes to stderr, redacted, and stdout stays JSON-RPC", async () => {
  const hub = await makeHub();
  await Bun.write(join(hub, "jade.json"), JSON.stringify({ orgUrl: "https://me:token@example.org/org" }));
  const server = Bun.spawn([process.execPath, join(import.meta.dir, "index.ts"), hub], {
    env: serverEnv({ JADE_LOG_LEVEL: "debug" }),
    stdin: "pipe", stdout: "pipe", stderr: "pipe",
  });
  try {
    const send = (message: object) => server.stdin.write(JSON.stringify(message) + "\n");
    server.stdin.write(initialize);
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({ jsonrpc: "2.0", id: 2, method: "tools/call",
      params: { name: "jade_new", arguments: { name: "logged", apps: ["api"] } } });
    send({ jsonrpc: "2.0", id: 3, method: "tools/call",
      params: { name: "jade_status", arguments: { summary: true } } });
    await server.stdin.flush();
    // Read both replies before closing: shutdown drops unanswered requests.
    let stdout = "";
    const decoder = new TextDecoder();
    for await (const chunk of server.stdout) {
      stdout += decoder.decode(chunk, { stream: true });
      if (stdout.split("\n").length > 3) await server.stdin.end();
    }
    expect(await server.exited).toBe(0);
    const replies = stdout.trim().split("\n").map((line) => JSON.parse(line));
    expect(replies.map((reply) => reply.jsonrpc)).toEqual(["2.0", "2.0", "2.0"]);
    const stderr = await new Response(server.stderr).text();
    const logs = stderr.trim().split("\n").map((line) => JSON.parse(line));
    expect(logs).toContainEqual(expect.objectContaining({
      program: "git", span: "process.git", trace_id: expect.any(String),
    }));
    expect(stdout + stderr).not.toContain("token");
  } finally {
    server.kill("SIGKILL");
    await rm(hub, { recursive: true, force: true });
  }
}, 20000);

const initialize = JSON.stringify({
  jsonrpc: "2.0", id: 1, method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } },
}) + "\n";

for (const stop of ["stdin end", "SIGTERM", "SIGINT"] as const) {
  test(`${stop} waits for a running write, then exits cleanly`, async () => {
    const hub = await makeHub();
    const checkout = await holdCheckout(hub, "api");
    const server = Bun.spawn([process.execPath, join(import.meta.dir, "index.ts"), hub], {
      env: serverEnv(),
      stdin: "pipe", stdout: "pipe", stderr: "pipe",
    });
    try {
      server.stdin.write(initialize);
      server.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
      server.stdin.write(JSON.stringify({
        jsonrpc: "2.0", id: 2, method: "tools/call",
        params: { name: "jade_new", arguments: { name: "feature", apps: ["api"] } },
      }) + "\n");
      await server.stdin.flush();
      await checkout.started();
      if (stop === "stdin end") await server.stdin.end();
      else server.kill(stop);
      expect(await Promise.race([server.exited, Bun.sleep(300).then(() => "running")])).toBe("running");
      await checkout.release();
      expect(await server.exited).toBe(0);
      expect(await Bun.file(join(hub, "workspace", "feature", ".jade-group.json")).text()).toContain("api");
      expect(await new Response(server.stderr).text()).toBe("");
      // stdout carries only JSON-RPC.
      const lines = (await new Response(server.stdout).text()).trim().split("\n");
      expect(lines.map((line) => JSON.parse(line).jsonrpc)).toEqual(lines.map(() => "2.0"));
    } finally {
      server.kill("SIGKILL");
      await rm(hub, { recursive: true, force: true });
    }
  }, 20000);
}

const cliEntry = join(import.meta.dir, "../cli/index.ts");

/** `jade ...` as its own process, in `cwd` */
function jade(cwd: string, ...args: string[]) {
  const result = Bun.spawnSync([process.execPath, cliEntry, ...args], { cwd, env: serverEnv(), stdout: "pipe", stderr: "pipe" });
  return { exitCode: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
}

test("list filters and subset health agree between the CLI and stdio tools", async () => {
  const hub = await makeHub();
  for (const app of ["api", "web"]) git(hub, `--git-dir=.bare/${app}`, "worktree", "add", `main/${app}`, "main");
  // Made by hand: a partial workspace without metadata, and a checkout directly under workspace/.
  git(hub, "--git-dir=.bare/api", "worktree", "add", "-b", "old", "workspace/old/api");
  git(hub, "--git-dir=.bare/web", "worktree", "add", "-b", "spike", "workspace/spike");
  const { client } = await connect(hub);
  const tool = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    if (result.isError) throw new Error(JSON.stringify(result.content));
    return result.structuredContent as Record<string, any>;
  };
  const cli = (...args: string[]) => JSON.parse(jade(hub, ...args, "--json").stdout);
  try {
    for (const apps of [["api"], ["web"], ["api", "web"], ["unknown"], undefined]) {
      expect(await tool("jade_list", apps ? { apps } : {})).toEqual(cli("list", ...(apps ?? []).flatMap((a) => ["--app", a])));
    }
    expect(cli("list", "--app", "web").targets.map((t: any) => [t.name, t.kind])).toEqual([
      ["main", "default"], ["web@spike", "unmanaged"],
    ]);
    const invalid = jade(hub, "list", "--json", "--app");
    expect(invalid.exitCode).toBe(1);
    expect(invalid.stdout).toBe("");
    expect(JSON.parse(invalid.stderr).error.message).toContain("Expected an app name");

    // The direct checkout isn't a workspace: not listed, checked or extended.
    expect(await tool("jade_context")).toMatchObject({ workspaces: ["main", "old"] });
    const refused = await client.callTool({ name: "jade_new", arguments: { name: "spike", apps: ["api"] } });
    expect(refused.isError).toBe(true);
    expect(jade(hub, "new", "spike", "--apps", "api").exitCode).toBe(1);
    expect(await Bun.file(join(hub, "workspace", "spike", "api", ".git")).exists()).toBe(false);
    const inside = await connect(join(hub, "workspace", "spike"));
    try {
      const doctor = await inside.client.callTool({ name: "jade_doctor", arguments: {} });
      expect(JSON.parse(jade(join(hub, "workspace", "spike"), "doctor", "--dry-run", "--json").stdout))
        .toEqual(doctor.structuredContent);
    } finally {
      await inside.client.close();
    }

    // A new handle each time: one that saw the file missing keeps its size as 0.
    const meta = () => Bun.file(join(hub, "workspace", "old", ".jade-group.json"));
    const kinds = (report: Record<string, any>) => report.entries.map((e: any) => [e.kind, e.outcome.status]);
    expect(kinds(await tool("jade_doctor", { name: "old" }))).toEqual([["missing-worktree", "skipped"]]);
    expect(kinds(cli("doctor", "old", "--adopt", "--dry-run"))).toEqual([["adopt", "would-fix"]]);
    expect(await meta().exists()).toBe(false);
    expect(kinds(cli("doctor", "old", "--adopt"))).toEqual([["adopt", "fixed"]]);
    expect(await meta().json()).toEqual({ kind: "subset", branches: { api: "old" } });
    expect(await tool("jade_doctor", { name: "old" })).toEqual(cli("doctor", "old", "--dry-run"));
    expect((await tool("jade_doctor", { name: "old" })).entries).toEqual([]);
    const status = await tool("jade_status", { name: "old" });
    const { herdr: _, ...expected } = cli("status", "old");
    expect(status).toEqual(expected);
    expect(status.attention.map((a: any) => a.kind)).not.toContain("missing-worktree");
  } finally {
    await client.close();
    await rm(hub, { recursive: true, force: true });
  }
}, 30000);

test("adoption previews by default, writes only when confirmed, and matches the CLI", async () => {
  const hub = await makeHub();
  for (const app of ["api", "web"]) git(hub, `--git-dir=.bare/${app}`, "worktree", "add", `main/${app}`, "main");
  // Partial workspaces from before subset metadata; `spike` is a checkout, not a workspace.
  for (const name of ["old", "twin", "broken", "future", "linked", "review"]) {
    git(hub, "--git-dir=.bare/api", "worktree", "add", "-b", name, `workspace/${name}/api`);
  }
  git(hub, "--git-dir=.bare/web", "worktree", "add", "-b", "spike", "workspace/spike");
  await mkdir(join(hub, "workspace", "empty"));
  await Bun.write(join(hub, ".env", "api", ".env"), "SECRET=1");
  const marker = (name: string) => join(hub, "workspace", name, ".jade-group.json");
  const kept = {
    broken: "{ not json",
    future: JSON.stringify({ kind: "something-newer", branches: { api: "x" } }),
    review: JSON.stringify({ kind: "review", ticket: "review", branches: { api: "review" } }),
  };
  for (const [name, text] of Object.entries(kept)) await Bun.write(marker(name), text);
  const outside = join(hub, "outside.json");
  await symlink(outside, marker("linked"));
  const read = (path: string) => readFile(path, "utf8").catch(() => null);

  const { client } = await connect(hub);
  const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args });
  const apply = (name: string) => call("jade_doctor_adopt", { name, confirm: true });
  const cli = (...args: string[]) => JSON.parse(jade(hub, ...args, "--json").stdout);
  try {
    // No writes without saying so, on either tool.
    const preview = await call("jade_doctor", { name: "old", adopt: true });
    expect(preview.structuredContent).toEqual(cli("doctor", "old", "--adopt", "--dry-run"));
    expect(preview.structuredContent).toMatchObject({
      dryRun: true, entries: [{ kind: "adopt", outcome: { status: "would-fix" } }, { kind: "missing-env" }],
    });
    expect((await call("jade_doctor", { adopt: true })).structuredContent).toEqual(cli("doctor", "--adopt", "--dry-run"));
    for (const args of [{ name: "old" }, { name: "old", confirm: false }, { confirm: true }, { name: "../old", confirm: true }]) {
      expect((await call("jade_doctor_adopt", args)).isError).toBe(true);
    }
    expect((await call("jade_doctor", { name: "old", adopt: true, dryRun: false })).isError).toBe(true);
    expect(await read(marker("old"))).toBeNull();

    // Applying writes what the CLI writes, and no other repair.
    git(join(hub, "workspace", "old", "api"), "checkout", "--detach");
    const applied = await apply("old");
    expect(applied.structuredContent).toMatchObject({
      workspace: "old", adopted: true, branches: { api: "old" },
      entries: [
        { app: "api", kind: "detached-head", outcome: { status: "would-fix" } },
        { app: "api", kind: "missing-env", outcome: { status: "would-fix" } },
      ],
    });
    expect(git(join(hub, "workspace", "old", "api"), "branch", "--show-current")).toBe("");
    expect(await read(join(hub, "workspace", "old", "api", ".env"))).toBeNull();
    const written = await read(marker("old"));
    cli("doctor", "twin", "--adopt");
    expect(written).toBe((await read(marker("twin")))!.replace("twin", "old"));

    // Again: nothing to do, nothing rewritten.
    const again = await apply("old");
    expect(again.isError).toBeUndefined();
    expect(again.structuredContent).toMatchObject({ adopted: false, reason: expect.stringContaining("already records") });
    expect(await read(marker("old"))).toBe(written);

    // Existing metadata, readable or not, is left byte for byte by both.
    for (const [name, text] of Object.entries(kept)) {
      expect((await apply(name)).structuredContent).toMatchObject({ adopted: false });
      jade(hub, "doctor", name, "--adopt");
      expect(await read(marker(name))).toBe(text);
    }
    expect((await apply("empty")).structuredContent).toMatchObject({ adopted: false });
    expect(await read(marker("empty"))).toBeNull();

    // Never main, a checkout, an unknown workspace, or through a link.
    for (const name of ["main", "spike", "absent", "linked"]) expect((await apply(name)).isError).toBe(true);
    jade(hub, "doctor", "linked", "--adopt");
    jade(hub, "doctor", "main", "--adopt");
    for (const path of [join(hub, "main", ".jade-group.json"), marker("spike"), marker("absent"), outside]) {
      expect(await read(path)).toBeNull();
    }
    expect((await lstat(marker("linked"))).isSymbolicLink()).toBe(true);
  } finally {
    await client.close();
    await rm(hub, { recursive: true, force: true });
  }
}, 30000);

test("adoption waits for a running jade_new; shutdown and cancellation drop it unstarted", async () => {
  const hub = await makeHub();
  for (const name of ["one", "two"]) git(hub, "--git-dir=.bare/api", "worktree", "add", "-b", name, `workspace/${name}/api`);
  const checkout = await holdCheckout(hub, "web");
  const { client, transport, logs } = await connect(hub, { JADE_LOG_LEVEL: "info" });
  const dropped = () => logs().match(/"command":"mcp jade_doctor_adopt","outcome":"interrupted"/g)?.length ?? 0;
  const marker = (name: string) => Bun.file(join(hub, "workspace", name, ".jade-group.json"));
  try {
    const creating = client.callTool({ name: "jade_new", arguments: { name: "busy", apps: ["web"] } }).catch(() => "closed");
    await checkout.started();
    const cancel = new AbortController();
    const cancelled = client.callTool({ name: "jade_doctor_adopt", arguments: { name: "one", confirm: true } },
      undefined, { signal: cancel.signal }).catch(() => "cancelled");
    const queued = client.callTool({ name: "jade_doctor_adopt", arguments: { name: "two", confirm: true } }).catch(() => "closed");
    // A read isn't held up, so once it answers the writes ahead of it are queued.
    expect((await client.callTool({ name: "jade_doctor", arguments: { name: "two", adopt: true } })).isError).toBeUndefined();
    cancel.abort();
    expect(await cancelled).toBe("cancelled");
    expect(await marker("two").exists()).toBe(false);
    process.kill(transport.pid!, "SIGTERM");
    // Both adoptions are over, the second dropped by the shutdown, before the running write may finish.
    while (dropped() < 2) await Bun.sleep(10);
    await checkout.release();
    await Promise.all([creating, queued]);
    await until(join(hub, "workspace", "busy", ".jade-group.json"));
    const alive = () => { try { return transport.pid !== null && process.kill(transport.pid, 0); } catch { return false; } };
    while (alive()) await Bun.sleep(10);
    for (const name of ["one", "two"]) {
      expect(await Bun.file(join(hub, "workspace", name, ".jade-group.json")).exists()).toBe(false);
    }
  } finally {
    await client.close();
    await rm(hub, { recursive: true, force: true });
  }
}, 20000);

test("a checkout beside a workspace's apps has no current workspace over MCP either", async () => {
  const hub = await makeHub();
  git(hub, "--git-dir=.bare/api", "worktree", "add", "-b", "feature", "workspace/feature/api");
  git(hub, "--git-dir=.bare/api", "worktree", "add", "-b", "scratch", "workspace/feature/scratch");
  try {
    for (const [cwd, workspace] of [["api", "feature"], ["scratch", null]] as const) {
      const { client } = await connect(join(hub, "workspace", "feature", cwd));
      try {
        expect((await client.callTool({ name: "jade_context", arguments: {} })).structuredContent).toMatchObject({ workspace });
        const view = workspace ? "workspace" : "hub";
        expect((await client.callTool({ name: "jade_status", arguments: {} })).structuredContent).toMatchObject({ view });
      } finally {
        await client.close();
      }
    }
  } finally {
    await rm(hub, { recursive: true, force: true });
  }
}, 20000);
