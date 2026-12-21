import { describe, test, expect, afterEach } from "bun:test";
import { join } from "path";
import { $ } from "bun";
import { makeListCommand } from "../list.ts";
import { withCapturedConsole, expectsExit, createTempDir, createLocalGitRepo } from "../../test/helpers.ts";
import { createMockGitDiscovery } from "../../test/mock-git-discovery.ts";
import { writeWorkspaceMeta } from "../../core/workspace-meta.ts";
import { createNavigationFixture, unmanagedWorktree, type NavigationFixture } from "../../test/navigation-fixture.ts";

describe("jade list", () => {
  let fx: NavigationFixture | undefined;
  let plain: string | undefined;

  afterEach(async () => {
    if (fx) await fx.tempDir.cleanup();
    fx = undefined;
    if (plain === undefined) delete process.env.JADE_PLAIN;
    else process.env.JADE_PLAIN = plain;
  });

  function plainMode() {
    plain = process.env.JADE_PLAIN;
    process.env.JADE_PLAIN = "1";
  }

  async function json(cwd?: string) {
    const f = fx!;
    const cmd = makeListCommand(f.mock.git, undefined, f.lister, cwd ?? f.root);
    const logs = await withCapturedConsole(() => cmd.run!({ args: { hub: f.root, json: true } } as any));
    expect(logs).toHaveLength(1);
    return JSON.parse(logs[0]!);
  }

  test("--json is one object: stage, scope, hub, current, and every target with its apps", async () => {
    fx = await createNavigationFixture();
    fx.mock.getState(fx.barePath("web"))!.statuses.set(fx.appPath("feat", "web"), { staged: 0, unstaged: 2, untracked: 0 });

    const out = await json(join(fx.root, "workspace", "feat", "api"));

    expect(out).toEqual({
      stage: "hub",
      scope: fx.root,
      hub: fx.root,
      current: "feat",
      targets: [
        {
          name: "main",
          path: join(fx.root, "main"),
          kind: "default",
          current: false,
          dirty: false,
          apps: [
            { name: "api", path: fx.appPath("main", "api"), branch: "main", detached: false, dirty: false },
            { name: "web", path: fx.appPath("main", "web"), branch: "main", detached: false, dirty: false },
          ],
        },
        {
          name: "feat",
          path: join(fx.root, "workspace", "feat"),
          kind: "workspace",
          current: true,
          dirty: true,
          apps: [
            { name: "api", path: fx.appPath("feat", "api"), branch: "feat", detached: false, dirty: false },
            { name: "web", path: fx.appPath("feat", "web"), branch: "feat", detached: false, dirty: true },
          ],
        },
      ],
    });
  });

  test("repeated --app filters before managed and unmanaged Git probes", async () => {
    fx = await createNavigationFixture(["api", "web", "docs"]);
    const f = fx;
    f.extraWorktrees.set("api", [unmanagedWorktree("/other/api", { branch: "fix" })]);
    f.mock.calls.length = 0;
    const scanned: string[] = [];
    const cmd = makeListCommand(f.mock.git, undefined, async (repo) => {
      scanned.push(repo);
      return f.lister(repo);
    }, f.root);
    const logs = await withCapturedConsole(() => cmd.run!({
      rawArgs: ["--app", "api", "--app=docs", "--app", "api", "--json"],
      args: { json: true, app: "api" },
    } as any));
    expect(scanned).toEqual([f.barePath("api"), f.barePath("docs")]);
    expect(f.mock.calls.some(({ args }) => String(args[0]).endsWith("/web"))).toBe(false);
    const { targets } = JSON.parse(logs[0]!);
    expect(targets.map((t: any) => [t.name, ...t.apps.map((a: any) => a.name)])).toEqual([
      ["main", "api", "docs"], ["feat", "api", "docs"], ["api@fix", "api"],
    ]);
  });

  test("unknown apps yield no targets", async () => {
    fx = await createNavigationFixture();
    const cmd = makeListCommand(fx.mock.git, undefined, fx.lister, fx.root);
    const logs = await withCapturedConsole(() => cmd.run!({ args: { app: "unknown", json: true } } as any));
    expect(JSON.parse(logs[0]!)).toMatchObject({ targets: [], current: null });
  });

  test("standalone filtering skips dirty checks for excluded apps", async () => {
    const dir = await createTempDir();
    try {
      const feat = join(dir.path, "feat");
      await writeWorkspaceMeta(feat, { kind: "standalone", branches: { api: "feat", web: "feat" } });
      const { git, calls } = createMockGitDiscovery(["api", "web"].map((name) => ({
        path: join(dir.path, name),
        worktrees: [{ path: join(feat, name), branch: "feat" }],
      })));
      const cmd = makeListCommand(undefined, undefined, undefined, feat, git);
      const logs = await withCapturedConsole(() => cmd.run!({ args: { app: "api", json: true } } as any));
      expect(JSON.parse(logs[0]!).targets.map((t: any) => t.apps.map((a: any) => a.name))).toEqual([["api"], ["api"]]);
      expect(calls.some((c) => c.method === "isDirty" && c.path.endsWith("/web"))).toBe(false);
    } finally {
      await dir.cleanup();
    }
  });

  test("--json has no current target when run from the hub's top folder", async () => {
    fx = await createNavigationFixture();
    const out = await json();
    expect(out.current).toBeNull();
    expect(out.targets.every((t: { current: boolean }) => !t.current)).toBe(true);
  });

  test("worktrees outside the layout are listed as unmanaged, detached ones included", async () => {
    fx = await createNavigationFixture();
    fx.extraWorktrees.set("api", [
      unmanagedWorktree("/elsewhere/api-hotfix", { branch: "hotfix" }),
      unmanagedWorktree("/elsewhere/api-loose", { detached: true, head: "c0ffee1234567890" }),
      unmanagedWorktree("/elsewhere/api-gone", { branch: "gone", prunable: true }),
      // inside the hub, but not where jade puts a workspace's app
      unmanagedWorktree(join(fx.root, "workspace", "feat", "api-scratch"), { branch: "scratch" }),
    ]);

    const out = await json();
    const unmanaged = out.targets.filter((t: { kind: string }) => t.kind === "unmanaged");

    expect(unmanaged.map((t: { name: string }) => t.name)).toEqual(["api@hotfix", "api@c0ffee1", "api@scratch"]);
    expect(unmanaged[0]).toMatchObject({
      path: "/elsewhere/api-hotfix",
      kind: "unmanaged",
      apps: [{ name: "api", path: "/elsewhere/api-hotfix", branch: "hotfix", detached: false }],
    });
    expect(unmanaged[1].apps[0]).toMatchObject({ branch: null, detached: true, head: "c0ffee1" });
    // the bare repo and the layout's own worktrees are never listed as unmanaged
    expect(out.targets).toHaveLength(2 + 3);
  });

  test("plain output labels unmanaged worktrees and marks the current target", async () => {
    plainMode();
    fx = await createNavigationFixture(["api"]);
    fx.extraWorktrees.set("api", [unmanagedWorktree("/elsewhere/api-hotfix", { branch: "hotfix" })]);
    const f = fx;
    const cmd = makeListCommand(f.mock.git, undefined, f.lister, join(f.root, "main", "api"));

    const out = (await withCapturedConsole(() => cmd.run!({ args: { hub: f.root } } as any))).join("\n");

    expect(out).toContain("* main/  [default]");
    expect(out).toContain("  feat/");
    expect(out).toContain("api                            (feat)");
    expect(out).toContain("Unmanaged worktrees");
    expect(out).toContain("api@hotfix  [unmanaged: /elsewhere/api-hotfix]");
    expect(out).not.toContain("\u001b[");
  });

  test("plain output shows dirty apps", async () => {
    plainMode();
    fx = await createNavigationFixture(["api"]);
    fx.mock.getState(fx.barePath("api"))!.statuses.set(fx.appPath("main", "api"), { staged: 1, unstaged: 0, untracked: 0 });
    const f = fx;
    const out = (
      await withCapturedConsole(() => makeListCommand(f.mock.git, undefined, f.lister, f.root).run!({ args: { hub: f.root } } as any))
    ).join("\n");
    expect(out).toContain("(main)  dirty");
  });

  test("outside a hub, a clone or a folder of clones it's an error", async () => {
    const dir = await createTempDir();
    try {
      const { git } = createMockGitDiscovery([]);
      await expectsExit(() =>
        makeListCommand(undefined, undefined, undefined, dir.path, git).run!({ args: { json: true } } as any)
      );
    } finally {
      await dir.cleanup();
    }
  });

  test("in a plain clone it lists the clone, its jade workspaces and hand-made worktrees, with no hub", async () => {
    const dir = await createTempDir();
    try {
      const api = await createLocalGitRepo(join(dir.path, "code", "api"));
      await $`git branch -M main`.cwd(api).quiet();
      const feat = join(dir.path, "code", "feat");
      await $`git worktree add -q -b feat ${join(feat, "api")}`.cwd(api).quiet();
      await writeWorkspaceMeta(feat, { kind: "standalone", name: "feat", branches: { api: "feat" } });
      await $`git worktree add -q -b spike ${join(dir.path, "code", "spike")}`.cwd(api).quiet();

      const logs = await withCapturedConsole(() =>
        makeListCommand(undefined, undefined, undefined, join(feat, "api")).run!({ args: { json: true } } as any)
      );
      const out = JSON.parse(logs[0]!);
      expect(out.stage).toBe("parallel");
      expect(out.scope).toBe(api);
      expect(out.hub).toBeNull();
      expect(out.current).toBe("feat");
      expect(out.targets.map((t: any) => [t.name, t.kind, t.path])).toEqual([
        ["api", "default", api],
        ["feat", "workspace", feat],
        ["api@spike", "unmanaged", join(dir.path, "code", "spike")],
      ]);
    } finally {
      await dir.cleanup();
    }
  });
});
