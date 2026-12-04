import { describe, test, expect, afterEach } from "bun:test";
import { existsSync } from "fs";
import { mkdir } from "fs/promises";
import { join, resolve } from "path";
import { $ } from "bun";
import { makeAddCommand } from "../add.ts";
import { makeRemoveCommand, REMOVE_APP_CHANGING } from "../remove.ts";
import { makeWorkspaceNewCommand } from "../workspace/new.ts";
import { makeWorkspaceAddCommand, WORKSPACE_ADD_DEPRECATED } from "../workspace/add.ts";
import workspaceCommand from "../workspace/index.ts";
import { createTempDir, expectsExit } from "../../test/helpers.ts";
import { createHubFixture, type HubFixture } from "../../test/hub-fixture.ts";
import { realConfigBackend } from "../../core/config-backend.ts";
import { getAppNames } from "../../core/config.ts";
import { readWorkspaceMeta } from "../../core/workspace-meta.ts";

const CLI = resolve(import.meta.dir, "../../../index.ts");

/** Runs fn, returning what it wrote to stderr and stdout (console.log included). */
async function captureOutput(fn: () => Promise<unknown>): Promise<{ stderr: string; stdout: string }> {
  let stderr = "";
  let stdout = "";
  const origErr = process.stderr.write.bind(process.stderr);
  const origOut = process.stdout.write.bind(process.stdout);
  const origLog = console.log;
  const origError = console.error;
  process.stderr.write = ((chunk: unknown) => ((stderr += String(chunk)), true)) as typeof process.stderr.write;
  process.stdout.write = ((chunk: unknown) => ((stdout += String(chunk)), true)) as typeof process.stdout.write;
  console.log = (...a: unknown[]) => void (stdout += a.map(String).join(" ") + "\n");
  console.error = (...a: unknown[]) => void (stderr += a.map(String).join(" ") + "\n");
  try {
    await fn();
  } finally {
    process.stderr.write = origErr;
    process.stdout.write = origOut;
    console.log = origLog;
    console.error = origError;
  }
  return { stderr, stdout };
}

describe("workspace verbs", () => {
  let fx: HubFixture;
  const origCwd = process.cwd();

  afterEach(async () => {
    process.chdir(origCwd);
    if (fx) await fx.tempDir.cleanup();
  });

  const newWorkspace = (args: Record<string, unknown>) =>
    makeWorkspaceNewCommand(fx.mock.git).run!({ args: { hub: fx.root, ...args } } as any);
  const addCmd = () => makeWorkspaceAddCommand(makeWorkspaceNewCommand(fx.mock.git), fx.mock.git);

  describe("workspace new", () => {
    test("creates the workspace with every app on a branch named after it", async () => {
      fx = await createHubFixture(["api", "web"]);
      await newWorkspace({ name: "feat", all: true });
      for (const app of ["api", "web"]) {
        expect(existsSync(fx.appPath("feat", app))).toBe(true);
        expect(fx.mock.calls.some((c) => c.method === "worktreeAdd" && c.args[1] === fx.appPath("feat", app) && c.args[2] === "feat")).toBe(true);
      }
    });

    test("--apps makes a subset workspace", async () => {
      fx = await createHubFixture(["api", "web"]);
      await newWorkspace({ name: "feat", apps: "api" });
      expect(existsSync(fx.appPath("feat", "web"))).toBe(false);
      expect((await readWorkspaceMeta(join(fx.root, "workspace", "feat")))?.kind).toBe("subset");
    });

    test("is registered under `workspace new` beside the deprecated `workspace add`", async () => {
      const subs = workspaceCommand.subCommands as Record<string, unknown>;
      expect(Object.keys(subs)).toEqual(expect.arrayContaining(["new", "add", "list", "remove", "update"]));
    });
  });

  describe("workspace add (deprecated spelling)", () => {
    test("still creates the workspace, and the notice goes to stderr only", async () => {
      fx = await createHubFixture(["api", "web"]);
      const { stderr, stdout } = await captureOutput(() =>
        addCmd().run!({ args: { name: "feat", all: true, hub: fx.root } } as any)
      );
      expect(existsSync(fx.appPath("feat", "api"))).toBe(true);
      expect(existsSync(fx.appPath("feat", "web"))).toBe(true);
      expect(stderr).toContain(WORKSPACE_ADD_DEPRECATED);
      expect(stderr).toContain("jade new <name>");
      expect(stderr).toContain("At 1.0");
      expect(stdout).not.toContain("deprecated");
    });

    test("with no name and no --repo, it explains instead of creating", async () => {
      fx = await createHubFixture(["api"]);
      await expectsExit(() => addCmd().run!({ args: { hub: fx.root } } as any));
    });

    test("--repo doesn't print the notice", async () => {
      fx = await createHubFixture(["api", "web"]);
      await newWorkspace({ name: "feat", apps: "api" });
      process.chdir(fx.appPath("feat", "api"));
      const { stderr } = await captureOutput(() => addCmd().run!({ args: { repo: "web", hub: fx.root } } as any));
      expect(stderr).not.toContain("deprecated");
    });
  });

  describe("workspace add --repo", () => {
    test("adds a hub app to the current workspace on its branch, and lists it in a subset workspace", async () => {
      fx = await createHubFixture(["api", "web"]);
      await newWorkspace({ name: "feat", apps: "api" });
      process.chdir(fx.appPath("feat", "api"));

      await addCmd().run!({ args: { repo: "web", hub: fx.root } } as any);

      expect(existsSync(fx.appPath("feat", "web"))).toBe(true);
      expect(fx.mock.calls.some((c) => c.method === "worktreeAdd" && c.args[1] === fx.appPath("feat", "web") && c.args[2] === "feat")).toBe(true);
      expect((await readWorkspaceMeta(join(fx.root, "workspace", "feat")))?.branches).toEqual({ api: "feat", web: "feat" });
    });

    test("uses the branch a review workspace expects for the app", async () => {
      fx = await createHubFixture(["api", "web"]);
      await newWorkspace({ name: "feat", apps: "api" });
      const { writeWorkspaceMeta } = await import("../../core/workspace-meta.ts");
      await writeWorkspaceMeta(join(fx.root, "workspace", "feat"), {
        kind: "review",
        ticket: "JADE-1",
        branches: { api: "feat", web: "JADE-1-web" },
      });
      process.chdir(join(fx.root, "workspace", "feat"));

      await addCmd().run!({ args: { repo: "web", hub: fx.root } } as any);

      expect(fx.mock.calls.some((c) => c.method === "worktreeAdd" && c.args[1] === fx.appPath("feat", "web") && c.args[2] === "JADE-1-web")).toBe(true);
    });

    test("copies the app's .env", async () => {
      fx = await createHubFixture(["api", "web"]);
      await newWorkspace({ name: "feat", apps: "api" });
      await mkdir(join(fx.root, ".env", "web"), { recursive: true });
      await Bun.write(join(fx.root, ".env", "web", ".env"), "KEY=1\n");
      process.chdir(join(fx.root, "workspace", "feat"));

      await addCmd().run!({ args: { repo: "web", hub: fx.root } } as any);

      expect(await Bun.file(join(fx.appPath("feat", "web"), ".env")).text()).toBe("KEY=1\n");
    });

    test("refuses an app that isn't in the hub, one already here, a name, and anywhere but a workspace", async () => {
      fx = await createHubFixture(["api", "web"]);
      await newWorkspace({ name: "feat", apps: "api" });

      process.chdir(fx.appPath("feat", "api"));
      await expectsExit(() => addCmd().run!({ args: { repo: "ghost", hub: fx.root } } as any));
      await expectsExit(() => addCmd().run!({ args: { repo: "api", hub: fx.root } } as any));
      await expectsExit(() => addCmd().run!({ args: { repo: "web", name: "feat", hub: fx.root } } as any));

      process.chdir(fx.appPath("main", "api"));
      await expectsExit(() => addCmd().run!({ args: { repo: "web", hub: fx.root } } as any));
      process.chdir(fx.root);
      await expectsExit(() => addCmd().run!({ args: { repo: "web", hub: fx.root } } as any));
      expect(existsSync(fx.appPath("feat", "web"))).toBe(false);
    });
  });

  describe("add inside a workspace", () => {
    const addRepo = (args: Record<string, unknown>) =>
      makeAddCommand(fx.mock.git).run!({ args: { hub: fx.root, ...args } } as any);
    const clones = () => fx.mock.calls.filter((c) => c.method === "cloneBare");

    test("registers a new app and also puts it in the current workspace", async () => {
      fx = await createHubFixture(["api"]);
      await newWorkspace({ name: "feat", all: true });
      process.chdir(fx.appPath("feat", "api"));

      await addRepo({ repoNameOrUrl: "https://github.com/org/billing", name: "billing" });

      expect(getAppNames(await realConfigBackend.readConfig(fx.root))).toContain("billing");
      expect(existsSync(fx.appPath("main", "billing"))).toBe(true);
      expect(existsSync(fx.appPath("feat", "billing"))).toBe(true);
      expect(fx.mock.calls.some((c) => c.method === "worktreeAdd" && c.args[1] === fx.appPath("feat", "billing") && c.args[2] === "feat")).toBe(true);
    });

    test("records the new app in the workspace's metadata when it has some", async () => {
      fx = await createHubFixture(["api", "web"]);
      await newWorkspace({ name: "feat", apps: "api" });
      process.chdir(fx.appPath("feat", "api"));

      await addRepo({ repoNameOrUrl: "https://github.com/org/billing", name: "billing" });

      expect((await readWorkspaceMeta(join(fx.root, "workspace", "feat")))?.branches).toEqual({ api: "feat", billing: "feat" });
    });

    test("copies the new app's .env into the workspace worktree", async () => {
      fx = await createHubFixture(["api"]);
      await newWorkspace({ name: "feat", all: true });
      await mkdir(join(fx.root, ".env", "billing"), { recursive: true });
      await Bun.write(join(fx.root, ".env", "billing", ".env"), "A=1\n");
      process.chdir(join(fx.root, "workspace", "feat"));

      await addRepo({ repoNameOrUrl: "https://github.com/org/billing", name: "billing" });

      expect(await Bun.file(join(fx.appPath("feat", "billing"), ".env")).text()).toBe("A=1\n");
    });

    test("an app already in the hub just gets its worktree here, without a clone", async () => {
      fx = await createHubFixture(["api", "web"]);
      await newWorkspace({ name: "feat", apps: "api" });
      const before = clones().length;
      process.chdir(fx.appPath("feat", "api"));

      await addRepo({ repoNameOrUrl: "web" });

      expect(clones().length).toBe(before);
      expect(existsSync(fx.appPath("feat", "web"))).toBe(true);
      expect((await readWorkspaceMeta(join(fx.root, "workspace", "feat")))?.branches.web).toBe("feat");
    });

    test("an app already in this workspace is an error", async () => {
      fx = await createHubFixture(["api"]);
      await newWorkspace({ name: "feat", all: true });
      process.chdir(fx.appPath("feat", "api"));
      await expectsExit(() => addRepo({ repoNameOrUrl: "api" }));
    });

    test("outside a workspace it is today's add: main/ only, and an existing app is an error", async () => {
      fx = await createHubFixture(["api"]);
      await newWorkspace({ name: "feat", all: true });

      process.chdir(fx.root);
      await addRepo({ repoNameOrUrl: "https://github.com/org/billing", name: "billing" });
      expect(existsSync(fx.appPath("main", "billing"))).toBe(true);
      expect(existsSync(fx.appPath("feat", "billing"))).toBe(false);
      await expectsExit(() => addRepo({ repoNameOrUrl: "billing" }));

      process.chdir(fx.appPath("main", "api"));
      await addRepo({ repoNameOrUrl: "https://github.com/org/ledger", name: "ledger" });
      expect(existsSync(fx.appPath("feat", "ledger"))).toBe(false);
      await expectsExit(() => addRepo({ repoNameOrUrl: "ledger" }));
    });
  });

  describe("add --new", () => {
    const withCreate = () => makeAddCommand(fx.mock.git);

    test("makes a local-only app, like create", async () => {
      fx = await createHubFixture(["api"]);
      await withCreate().run!({ args: { repoNameOrUrl: "billing", new: true, hub: fx.root } } as any);

      expect(fx.mock.calls.find((c) => c.method === "initRepo")?.args).toEqual([
        fx.barePath("billing"),
        fx.appPath("main", "billing"),
        "main",
      ]);
      expect(getAppNames(await realConfigBackend.readConfig(fx.root))).toContain("billing");
      expect(await fx.mock.git.hasOrigin(fx.barePath("billing"))).toBe(false);
    });

    test("inside a workspace the app lands there too, and -b sets the default branch", async () => {
      fx = await createHubFixture(["api"]);
      await newWorkspace({ name: "feat", all: true });
      process.chdir(fx.appPath("feat", "api"));

      await withCreate().run!({ args: { repoNameOrUrl: "billing", new: true, branch: "develop", hub: fx.root } } as any);

      expect(fx.mock.calls.find((c) => c.method === "initRepo")?.args[2]).toBe("develop");
      expect(existsSync(fx.appPath("feat", "billing"))).toBe(true);
      expect((await realConfigBackend.readConfig(fx.root)).apps).toContainEqual({ name: "billing", defaultBranch: "develop" });
    });

    test("doesn't clone, and rejects --name", async () => {
      fx = await createHubFixture([]);
      await expectsExit(() =>
        withCreate().run!({ args: { repoNameOrUrl: "billing", new: true, name: "x", hub: fx.root } } as any)
      );
      expect(fx.mock.calls.some((c) => c.method === "cloneBare")).toBe(false);
    });

    test("refuses what create refuses, with no repo made", async () => {
      fx = await createHubFixture(["api"]);
      for (const repoNameOrUrl of ["api", "bad name"]) {
        await expectsExit(() => withCreate().run!({ args: { repoNameOrUrl, new: true, hub: fx!.root } } as any));
      }
      expect(fx.mock.calls.some((c) => c.method === "initRepo")).toBe(false);
    });
  });

  describe("remove notice", () => {
    const remove = (args: Record<string, unknown>) =>
      makeRemoveCommand(fx.mock.git).run!({ args: { name: "web", force: true, ...args } } as any);

    test("inside a workspace it warns on stderr only, and still removes from the hub", async () => {
      fx = await createHubFixture(["api", "web"]);
      await newWorkspace({ name: "feat", all: true });
      process.chdir(fx.appPath("feat", "api"));

      const { stderr, stdout } = await captureOutput(() => remove({ hub: undefined }));
      expect(stderr).toContain(REMOVE_APP_CHANGING);
      expect(stderr).toContain("At 1.0");
      expect(stdout).not.toContain("At 1.0");
      expect(getAppNames(await realConfigBackend.readConfig(fx.root))).not.toContain("web");
    });

    test("not from main, the hub root, or with --hub", async () => {
      fx = await createHubFixture(["api", "web", "db"]);
      await newWorkspace({ name: "feat", all: true });

      process.chdir(fx.appPath("main", "api"));
      expect((await captureOutput(() => remove({ name: "web" }))).stderr).not.toContain("At 1.0");
      process.chdir(fx.root);
      expect((await captureOutput(() => remove({ name: "db" }))).stderr).not.toContain("At 1.0");

      process.chdir(fx.appPath("feat", "api"));
      expect((await captureOutput(() => remove({ name: "api", hub: fx.root }))).stderr).not.toContain("At 1.0");
    });
  });
});

describe("the real CLI", () => {
  let hub: string;
  let cleanup: () => Promise<void>;

  afterEach(async () => {
    await cleanup?.();
  });

  async function emptyHub() {
    const t = await createTempDir();
    cleanup = t.cleanup;
    hub = join(t.path, "hub");
    await $`bun ${CLI} init ${hub}`.quiet();
  }

  test("`jade new` and `jade workspace new` create a workspace and say nothing about deprecation", async () => {
    await emptyHub();
    const a = await $`bun ${CLI} new one --hub ${hub}`.env({ ...process.env, JADE_PLAIN: "1" }).quiet();
    const b = await $`bun ${CLI} workspace new two --hub ${hub}`.env({ ...process.env, JADE_PLAIN: "1" }).quiet();
    expect(existsSync(join(hub, "workspace", "one"))).toBe(true);
    expect(existsSync(join(hub, "workspace", "two"))).toBe(true);
    expect(a.stderr.toString()).not.toContain("deprecated");
    expect(b.stderr.toString()).not.toContain("deprecated");
  });

  test("`jade workspace add <name>` still creates one; the deprecation is on stderr, not stdout", async () => {
    await emptyHub();
    const r = await $`bun ${CLI} workspace add legacy --hub ${hub}`.env({ ...process.env, JADE_PLAIN: "1" }).quiet();
    expect(existsSync(join(hub, "workspace", "legacy"))).toBe(true);
    expect(r.stderr.toString()).toContain("jade new <name>");
    expect(r.stdout.toString()).not.toContain("deprecated");
  });
});
