import { describe, test, expect, afterEach } from "bun:test";
import { writeFile, mkdir, rm } from "fs/promises";
import { join } from "path";
import { doctorWorkspace } from "../../core/doctor.ts";
import { makeDoctorCommand } from "../doctor.ts";
import { makeWorkspaceNewCommand } from "../workspace/new.ts";
import { expectsExit, withCapturedConsole } from "../../test/helpers.ts";
import { createHubFixture, type HubFixture } from "../../test/hub-fixture.ts";
import { realFileSystemBackend } from "../../adapters/fs-backend.ts";
import { realConfigBackend } from "../../core/config-backend.ts";
import { readWorkspaceMeta, writeWorkspaceMeta } from "../../core/workspace-meta.ts";

describe("doctor", () => {
  let fx: HubFixture;

  afterEach(async () => {
    if (fx) await fx.tempDir.cleanup();
  });

  /**
   * A default-shape workspace holding only `apps`, so every other app counts as
   * missing: what a workspace made before those apps joined the hub looks like.
   * `--apps` alone would record a subset that expects the others absent.
   */
  async function addWorkspace(name: string, apps: string) {
    await makeWorkspaceNewCommand(fx.mock.git).run!({ args: { name, apps, hub: fx.root } } as any);
    await rm(join(fx.root, "workspace", name, ".jade-group.json"), { force: true });
  }

  const run = async (workspace: string, opts: { dryRun?: boolean; addMissing?: boolean; adopt?: boolean } = {}) =>
    doctorWorkspace(fx.root, workspace, fx.mock.git, realFileSystemBackend, await realConfigBackend.readConfig(fx.root), {
      dryRun: false,
      addMissing: false,
      ...opts,
    });

  test("leaves a workspace's apps on whatever branch they've moved to", async () => {
    fx = await createHubFixture(["api"]);
    await addWorkspace("feat", "api");
    const state = fx.mock.getState(fx.barePath("api"))!;
    state.worktrees.set(fx.appPath("feat", "api"), "feat-renamed");

    expect(await run("feat")).toEqual([]);
    expect(state.worktrees.get(fx.appPath("feat", "api"))).toBe("feat-renamed");
  });

  test("puts a drifted app in main back on its default branch", async () => {
    fx = await createHubFixture(["api"]);
    const state = fx.mock.getState(fx.barePath("api"))!;
    state.worktrees.set(fx.appPath("main", "api"), "side");

    const entries = await run("main");

    expect(entries).toEqual([
      expect.objectContaining({ app: "api", kind: "branch-drift", outcome: { status: "fixed", detail: "checked out main" } }),
    ]);
    expect(state.worktrees.get(fx.appPath("main", "api"))).toBe("main");
  });

  test("a branch behind the default branch isn't something doctor reports", async () => {
    fx = await createHubFixture(["api"]);
    await addWorkspace("feat", "api");
    fx.mock.getState(fx.barePath("api"))!.baseComparisons.set(fx.appPath("feat", "api"), {
      ref: "origin/main",
      behind: 7,
      ahead: 0,
      related: true,
    });
    expect(await run("feat")).toEqual([]);
  });

  test("reports an origin that doesn't match the branch's history, without touching it", async () => {
    fx = await createHubFixture(["api"]);
    await addWorkspace("feat", "api");
    fx.mock.getState(fx.barePath("api"))!.baseComparisons.set(fx.appPath("feat", "api"), {
      ref: "origin/main",
      behind: 12,
      ahead: 3,
      related: false,
    });
    const entries = await run("feat");
    expect(entries).toEqual([
      expect.objectContaining({
        app: "api",
        kind: "origin-mismatch",
        outcome: { status: "skipped", detail: expect.stringContaining("git remote -v in .bare/api") },
      }),
    ]);
  });

  test("dry run reports without checking out", async () => {
    fx = await createHubFixture(["api"]);
    const state = fx.mock.getState(fx.barePath("api"))!;
    state.worktrees.set(fx.appPath("main", "api"), "side");

    const entries = await run("main", { dryRun: true });

    expect(entries[0]!.outcome.status).toBe("would-fix");
    expect(state.worktrees.get(fx.appPath("main", "api"))).toBe("side");
  });

  test("won't check out over uncommitted changes", async () => {
    fx = await createHubFixture(["api"]);
    const state = fx.mock.getState(fx.barePath("api"))!;
    state.worktrees.set(fx.appPath("main", "api"), "side");
    state.statuses.set(fx.appPath("main", "api"), { staged: 0, unstaged: 1, untracked: 0 });

    const entries = await run("main");

    expect(entries[0]!.outcome).toEqual(
      expect.objectContaining({ status: "skipped", detail: expect.stringContaining("uncommitted changes") })
    );
    expect(state.worktrees.get(fx.appPath("main", "api"))).toBe("side");
  });

  test("won't steal a branch checked out in another worktree", async () => {
    fx = await createHubFixture(["api"]);
    const state = fx.mock.getState(fx.barePath("api"))!;
    state.worktrees.set(fx.appPath("main", "api"), "side");
    state.worktrees.set(join(fx.root, "elsewhere"), "main");

    const entries = await run("main");

    expect(entries[0]!.outcome).toEqual(
      expect.objectContaining({ status: "skipped", detail: expect.stringContaining("is checked out at") })
    );
  });

  test("puts a detached app back on the workspace branch", async () => {
    fx = await createHubFixture(["api"]);
    await addWorkspace("feat", "api");
    const state = fx.mock.getState(fx.barePath("api"))!;
    state.worktrees.set(fx.appPath("feat", "api"), "HEAD");

    const entries = await run("feat");

    expect(entries).toEqual([
      expect.objectContaining({ app: "api", kind: "detached-head", outcome: { status: "fixed", detail: "checked out feat" } }),
    ]);
  });

  test("copies a missing .env", async () => {
    fx = await createHubFixture(["api"]);
    await addWorkspace("feat", "api");
    await mkdir(join(fx.root, ".env", "api"), { recursive: true });
    await writeFile(join(fx.root, ".env", "api", ".env"), "K=1\n");

    const entries = await run("feat");

    expect(entries.map((e) => [e.kind, e.outcome.status])).toEqual([["missing-env", "fixed"]]);
    expect(await realFileSystemBackend.pathExists(join(fx.appPath("feat", "api"), ".env"))).toBe(true);
  });

  test("adds missing worktrees only with --add-missing", async () => {
    fx = await createHubFixture(["api", "web"]);
    await addWorkspace("feat", "api");

    expect((await run("feat"))[0]!.outcome.status).toBe("skipped");

    const entries = await run("feat", { addMissing: true });
    expect(entries[0]!.outcome.status).toBe("fixed");
    expect(fx.mock.getState(fx.barePath("web"))!.worktrees.get(fx.appPath("feat", "web"))).toBe("feat");
  });

  describe("--adopt", () => {
    const metaOf = (name: string) => readWorkspaceMeta(join(fx.root, "workspace", name));

    test("records the apps a default-shape workspace holds, so the rest stop being missing", async () => {
      fx = await createHubFixture(["api", "web"]);
      await addWorkspace("feat", "api");
      expect(await metaOf("feat")).toBeNull();

      const entries = await run("feat", { adopt: true });

      expect(entries.map((e) => [e.kind, e.outcome.status])).toEqual([["adopt", "fixed"]]);
      expect(await metaOf("feat")).toEqual({ kind: "subset", branches: { api: "feat" } });
      expect(await run("feat")).toEqual([]);
    });

    test("without --adopt the missing apps are still reported and nothing is written", async () => {
      fx = await createHubFixture(["api", "web"]);
      await addWorkspace("feat", "api");

      expect((await run("feat")).map((e) => e.kind)).toEqual(["missing-worktree"]);
      expect(await metaOf("feat")).toBeNull();
    });

    test("leaves malformed metadata untouched", async () => {
      fx = await createHubFixture(["api", "web"]);
      await addWorkspace("feat", "api");
      const path = join(fx.root, "workspace", "feat", ".jade-group.json");
      await writeFile(path, "{");
      expect((await run("feat", { adopt: true })).map((e) => e.kind)).not.toContain("adopt");
      expect(await realFileSystemBackend.readFile(path)).toBe("{");
    });

    test("dry run writes nothing but diagnoses as if it had", async () => {
      fx = await createHubFixture(["api", "web"]);
      await addWorkspace("feat", "api");

      const entries = await run("feat", { adopt: true, dryRun: true });

      expect(entries.map((e) => [e.kind, e.outcome.status])).toEqual([["adopt", "would-fix"]]);
      expect(await metaOf("feat")).toBeNull();
    });

    test("leaves a workspace that holds every app alone", async () => {
      fx = await createHubFixture(["api", "web"]);
      await addWorkspace("feat", "api,web");

      expect(await run("feat", { adopt: true })).toEqual([]);
      expect(await metaOf("feat")).toBeNull();
    });

    test("leaves a workspace that holds no apps alone", async () => {
      fx = await createHubFixture(["api", "web"]);
      await mkdir(join(fx.root, "workspace", "empty"), { recursive: true });

      expect((await run("empty", { adopt: true })).map((e) => e.kind)).not.toContain("adopt");
      expect(await metaOf("empty")).toBeNull();
    });

    test("keeps existing metadata, such as a review workspace's recorded branches", async () => {
      fx = await createHubFixture(["api", "web"]);
      await fx.mock.git.worktreeAdd(fx.barePath("api"), fx.appPath("JADE-7", "api"), "feature/JADE-7");
      const review = { kind: "review", ticket: "JADE-7", branches: { api: "feature/JADE-7" } } as const;
      await writeWorkspaceMeta(join(fx.root, "workspace", "JADE-7"), review);

      await run("JADE-7", { adopt: true });

      expect(await metaOf("JADE-7")).toEqual(review);
    });

    test("never adopts main", async () => {
      fx = await createHubFixture(["api", "web"]);
      fx.mock.getState(fx.barePath("api"))!.worktrees.set(fx.appPath("main", "api"), "main");

      expect((await run("main", { adopt: true })).map((e) => e.kind)).not.toContain("adopt");
      expect(await realFileSystemBackend.pathExists(join(fx.root, "main", ".jade-group.json"))).toBe(false);
    });
  });

  test("a review workspace expects its recorded branches and no other apps", async () => {
    fx = await createHubFixture(["api", "web"]);
    const state = fx.mock.getState(fx.barePath("api"))!;
    state.remoteBranches.add("feature/JADE-7");
    await fx.mock.git.worktreeAdd(fx.barePath("api"), fx.appPath("JADE-7", "api"), "feature/JADE-7");
    await writeWorkspaceMeta(join(fx.root, "workspace", "JADE-7"), {
      kind: "review",
      ticket: "JADE-7",
      branches: { api: "feature/JADE-7" },
    });

    expect(await run("JADE-7", { addMissing: true })).toEqual([]);
  });

  test("main expects each app's configured default branch", async () => {
    fx = await createHubFixture(["api"]);
    await realConfigBackend.writeConfig(fx.root, { apps: [{ name: "api", defaultBranch: "develop" }] });
    fx.mock.getState(fx.barePath("api"))!.worktrees.set(fx.appPath("main", "api"), "develop");

    expect(await run("main")).toEqual([]);
  });

  test("command exits 1 while problems remain and 0 when clear", async () => {
    fx = await createHubFixture(["api", "web"]);
    await addWorkspace("feat", "api");
    const cmd = makeDoctorCommand(fx.mock.git);

    await expectsExit(async () => {
      await withCapturedConsole(() => cmd.run!({ args: { name: "feat", hub: fx.root, json: true } } as any));
    });

    const out = await withCapturedConsole(() =>
      cmd.run!({ args: { name: "feat", hub: fx.root, json: true, addMissing: true } } as any)
    );
    const report = JSON.parse(out.join(""));
    expect(report.entries).toEqual([
      expect.objectContaining({ app: "web", kind: "missing-worktree", outcome: expect.objectContaining({ status: "fixed" }) }),
    ]);
    // jade 0.4's names, with the pre-0.4 ones beside them for older readers.
    expect(report).toMatchObject({ hub: fx.root, root: fx.root, workspaces: ["feat"], groups: ["feat"] });
    expect(report.entries[0]).toMatchObject({ workspace: "feat", group: "feat" });
  });
});
