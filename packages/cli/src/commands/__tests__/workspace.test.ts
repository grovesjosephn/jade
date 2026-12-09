import { describe, test, expect, afterEach } from "bun:test";
import { join } from "path";
import { makeWorkspaceNewCommand, type SelectAppsFn } from "../workspace/new.ts";
import { resolveAppsList } from "../../core/workspace-apps.ts";
import { makeWorkspaceListCommand } from "../workspace/list.ts";
import { makeWorkspaceRemoveCommand } from "../workspace/remove.ts";
import { makeWorkspaceUpdateCommand } from "../workspace/update.ts";
import { makeAddCommand } from "../add.ts";
import {
  createTempDir,
  withCapturedConsole,
  expectsExit,
} from "../../test/helpers.ts";
import { createMockGitBackend } from "../../test/mock-git-backend.ts";
import { createMockFileSystemBackend } from "../../test/mock-filesystem-backend.ts";
import { createMockConfigBackend } from "../../test/mock-config-backend.ts";
import { makeInitCommand } from "../init.ts";
import { createHubFixture } from "../../test/hub-fixture.ts";
import { realFileSystemBackend } from "../../adapters/fs-backend.ts";
import { expectedBranch, readWorkspaceMeta } from "../../core/workspace-meta.ts";

/** Stub that auto-selects all provided apps — mirrors `-a` behavior for tests. */
const selectAll: SelectAppsFn = async (apps) => apps;

/** Stub factory that selects only the given named app. */
const selectOnly = (appName: string): SelectAppsFn => async (_apps) => [appName];

/** Stub that simulates the user cancelling the prompt. */
const selectNone: SelectAppsFn = async (_apps) => Symbol("cancel");

describe("workspace new command", () => {
  let tempDir: Awaited<ReturnType<typeof createTempDir>>;

  afterEach(async () => {
    if (tempDir) await tempDir.cleanup();
  });

  test("creates new workspace with worktrees for all apps", async () => {
    tempDir = await createTempDir();
    const hubPath = join(tempDir.path, "ws");
    const { fs } = createMockFileSystemBackend();
    const { config } = createMockConfigBackend();
    const initCmd = makeInitCommand(fs, config);
    await initCmd.run!({ args: { path: hubPath } } as any);

    const { git } = createMockGitBackend();
    const addCmd = makeAddCommand(git, fs, config);
    const workspaceAddCmd = makeWorkspaceNewCommand(git, selectAll, fs);

    await addCmd.run!({
      args: { repoNameOrUrl: "https://github.com/org/app", name: "app", hub: hubPath },
    } as any);

    await workspaceAddCmd.run!({
      args: { name: "feat-auth", hub: hubPath },
    } as any);

    expect(await fs.pathExists(join(hubPath, "workspace", "feat-auth", "app"))).toBe(true);
  });

  test("-a flag adds all apps without prompting", async () => {
    tempDir = await createTempDir();
    const hubPath = join(tempDir.path, "ws");
    const { fs } = createMockFileSystemBackend();
    const { config } = createMockConfigBackend();
    const initCmd = makeInitCommand(fs, config);
    await initCmd.run!({ args: { path: hubPath } } as any);

    const { git } = createMockGitBackend();
    const addCmd = makeAddCommand(git, fs, config);
    // selectNone would exit if called — proves -a never invokes the prompt
    const workspaceAddCmd = makeWorkspaceNewCommand(git, selectNone, fs);

    await addCmd.run!({
      args: { repoNameOrUrl: "https://github.com/org/app", name: "app", hub: hubPath },
    } as any);

    await workspaceAddCmd.run!({
      args: { name: "feat-all", hub: hubPath, all: true },
    } as any);

    expect(await fs.pathExists(join(hubPath, "workspace", "feat-all", "app"))).toBe(true);
  });

  test("prompt selection creates only selected apps", async () => {
    tempDir = await createTempDir();
    const hubPath = join(tempDir.path, "ws");
    const { fs } = createMockFileSystemBackend();
    const { config } = createMockConfigBackend();
    const initCmd = makeInitCommand(fs, config);
    await initCmd.run!({ args: { path: hubPath } } as any);

    const { git } = createMockGitBackend();
    const addCmd = makeAddCommand(git, fs, config);
    const workspaceAddCmd = makeWorkspaceNewCommand(git, selectOnly("alpha"), fs);

    await addCmd.run!({
      args: { repoNameOrUrl: "https://github.com/org/alpha", name: "alpha", hub: hubPath },
    } as any);
    await addCmd.run!({
      args: { repoNameOrUrl: "https://github.com/org/beta", name: "beta", hub: hubPath },
    } as any);

    await workspaceAddCmd.run!({
      args: { name: "feat-partial", hub: hubPath },
    } as any);

    // alpha is selected explicitly, beta is not
    expect(await fs.pathExists(join(hubPath, "workspace", "feat-partial", "alpha"))).toBe(true);
    expect(await fs.pathExists(join(hubPath, "workspace", "feat-partial", "beta"))).toBe(false);
  });

  test("existing workspace shows prompt for repos not yet added", async () => {
    tempDir = await createTempDir();
    const hubPath = join(tempDir.path, "ws");
    const { fs } = createMockFileSystemBackend();
    const { config } = createMockConfigBackend();
    const initCmd = makeInitCommand(fs, config);
    await initCmd.run!({ args: { path: hubPath } } as any);

    const { git } = createMockGitBackend();
    const addCmd = makeAddCommand(git, fs, config);

    await addCmd.run!({
      args: { repoNameOrUrl: "https://github.com/org/alpha", name: "alpha", hub: hubPath },
    } as any);
    await addCmd.run!({
      args: { repoNameOrUrl: "https://github.com/org/beta", name: "beta", hub: hubPath },
    } as any);

    // First run: create the workspace with only alpha
    const workspaceAddFirst = makeWorkspaceNewCommand(git, selectOnly("alpha"), fs);
    await workspaceAddFirst.run!({
      args: { name: "feat-inc", hub: hubPath },
    } as any);

    expect(await fs.pathExists(join(hubPath, "workspace", "feat-inc", "alpha"))).toBe(true);
    expect(await fs.pathExists(join(hubPath, "workspace", "feat-inc", "beta"))).toBe(false);

    // Second run: directory exists — should offer only beta and add it.
    // This is the case that most directly depends on the filesystem fake's
    // real-disk fallback: workspace/new.ts's own `fs.pathExists` check on the
    // workspace directory (created virtually, above) must agree with what the
    // *git* fake (a separate mock, doing real mkdir under the hood) did to
    // the alpha worktree in the first run.
    const workspaceAddSecond = makeWorkspaceNewCommand(git, selectAll, fs);
    await workspaceAddSecond.run!({
      args: { name: "feat-inc", hub: hubPath },
    } as any);

    expect(await fs.pathExists(join(hubPath, "workspace", "feat-inc", "beta"))).toBe(true);
  });

  test("existing workspace with all apps already added exits", async () => {
    tempDir = await createTempDir();
    const hubPath = join(tempDir.path, "ws");
    const { fs } = createMockFileSystemBackend();
    const { config } = createMockConfigBackend();
    const initCmd = makeInitCommand(fs, config);
    await initCmd.run!({ args: { path: hubPath } } as any);

    const { git } = createMockGitBackend();
    const addCmd = makeAddCommand(git, fs, config);
    const workspaceAddCmd = makeWorkspaceNewCommand(git, selectAll, fs);

    await addCmd.run!({
      args: { repoNameOrUrl: "https://github.com/org/app", name: "app", hub: hubPath },
    } as any);

    await workspaceAddCmd.run!({
      args: { name: "feat-full", hub: hubPath },
    } as any);

    // All apps already present — should exit
    await expectsExit(() =>
      workspaceAddCmd.run!({
        args: { name: "feat-full", hub: hubPath },
      } as any)
    );
  });

  test("cancelled selection exits without creating workspace", async () => {
    tempDir = await createTempDir();
    const hubPath = join(tempDir.path, "ws");
    const { fs } = createMockFileSystemBackend();
    const { config } = createMockConfigBackend();
    const initCmd = makeInitCommand(fs, config);
    await initCmd.run!({ args: { path: hubPath } } as any);

    const { git } = createMockGitBackend();
    const addCmd = makeAddCommand(git, fs, config);
    const workspaceAddCmd = makeWorkspaceNewCommand(git, selectNone, fs);

    await addCmd.run!({
      args: { repoNameOrUrl: "https://github.com/org/app", name: "app", hub: hubPath },
    } as any);

    await expectsExit(() =>
      workspaceAddCmd.run!({
        args: { name: "feat-cancel", hub: hubPath },
      } as any)
    );

    // workspace directory should have been cleaned up
    expect(await fs.pathExists(join(hubPath, "workspace", "feat-cancel"))).toBe(false);
  });

  test("--apps adds exactly the named apps without prompting", async () => {
    tempDir = await createTempDir();
    const hubPath = join(tempDir.path, "ws");
    const { fs } = createMockFileSystemBackend();
    const { config } = createMockConfigBackend();
    const initCmd = makeInitCommand(fs, config);
    await initCmd.run!({ args: { path: hubPath } } as any);

    const { git } = createMockGitBackend();
    const addCmd = makeAddCommand(git, fs, config);
    // selectNone would exit if called — proves --apps never invokes the prompt
    const workspaceAddCmd = makeWorkspaceNewCommand(git, selectNone, fs);

    await addCmd.run!({
      args: { repoNameOrUrl: "https://github.com/org/alpha", name: "alpha", hub: hubPath },
    } as any);
    await addCmd.run!({
      args: { repoNameOrUrl: "https://github.com/org/beta", name: "beta", hub: hubPath },
    } as any);

    await workspaceAddCmd.run!({
      args: { name: "feat-apps", hub: hubPath, apps: "alpha" },
    } as any);

    expect(await fs.pathExists(join(hubPath, "workspace", "feat-apps", "alpha"))).toBe(true);
    expect(await fs.pathExists(join(hubPath, "workspace", "feat-apps", "beta"))).toBe(false);
  });

  test("--apps rejects an unknown app name and cleans up a newly created workspace", async () => {
    tempDir = await createTempDir();
    const hubPath = join(tempDir.path, "ws");
    const { fs } = createMockFileSystemBackend();
    const { config } = createMockConfigBackend();
    const initCmd = makeInitCommand(fs, config);
    await initCmd.run!({ args: { path: hubPath } } as any);

    const { git } = createMockGitBackend();
    const addCmd = makeAddCommand(git, fs, config);
    const workspaceAddCmd = makeWorkspaceNewCommand(git, selectNone, fs);

    await addCmd.run!({
      args: { repoNameOrUrl: "https://github.com/org/alpha", name: "alpha", hub: hubPath },
    } as any);

    await expectsExit(() =>
      workspaceAddCmd.run!({
        args: { name: "feat-bad-app", hub: hubPath, apps: "does-not-exist" },
      } as any)
    );

    expect(await fs.pathExists(join(hubPath, "workspace", "feat-bad-app"))).toBe(false);
  });

  test("--apps exits cleanly when every named app is already in the workspace", async () => {
    tempDir = await createTempDir();
    const hubPath = join(tempDir.path, "ws");
    const { fs } = createMockFileSystemBackend();
    const { config } = createMockConfigBackend();
    const initCmd = makeInitCommand(fs, config);
    await initCmd.run!({ args: { path: hubPath } } as any);

    const { git } = createMockGitBackend();
    const addCmd = makeAddCommand(git, fs, config);
    const workspaceAddCmd = makeWorkspaceNewCommand(git, selectAll, fs);

    await addCmd.run!({
      args: { repoNameOrUrl: "https://github.com/org/alpha", name: "alpha", hub: hubPath },
    } as any);
    await addCmd.run!({
      args: { repoNameOrUrl: "https://github.com/org/beta", name: "beta", hub: hubPath },
    } as any);

    await workspaceAddCmd.run!({
      args: { name: "feat-again", hub: hubPath, apps: "alpha" },
    } as any);

    // beta still isn't present, but re-requesting alpha alone should exit rather than no-op silently
    await expectsExit(() =>
      workspaceAddCmd.run!({
        args: { name: "feat-again", hub: hubPath, apps: "alpha" },
      } as any)
    );
  });
});

describe("resolveAppsList", () => {
  test("splits, trims, and dedupes the requested app names", () => {
    const result = resolveAppsList(" alpha, beta ,alpha", ["alpha", "beta", "gamma"], ["alpha", "beta", "gamma"]);
    expect(result).toEqual({ selected: ["alpha", "beta"], invalid: [], alreadyPresent: [] });
  });

  test("separates unknown names from apps already present in the workspace", () => {
    const result = resolveAppsList("alpha,ghost,beta", ["alpha", "beta"], ["beta"]);
    expect(result).toEqual({ selected: ["beta"], invalid: ["ghost"], alreadyPresent: ["alpha"] });
  });
});

describe("workspace list command", () => {
  let tempDir: Awaited<ReturnType<typeof createTempDir>>;

  afterEach(async () => {
    if (tempDir) await tempDir.cleanup();
  });

  test("outputs workspaces and branches", async () => {
    tempDir = await createTempDir();
    const hubPath = join(tempDir.path, "ws");
    const { fs } = createMockFileSystemBackend();
    const { config } = createMockConfigBackend();
    const initCmd = makeInitCommand(fs, config);
    await initCmd.run!({ args: { path: hubPath } } as any);

    const { git } = createMockGitBackend();
    const addCmd = makeAddCommand(git, fs, config);
    const listCmd = makeWorkspaceListCommand(git, fs);

    await addCmd.run!({
      args: { repoNameOrUrl: "https://github.com/org/app", name: "app", hub: hubPath },
    } as any);

    const logs = await withCapturedConsole(() =>
      listCmd.run!({ args: { hub: hubPath } } as any)
    );

    expect(logs.some((l) => l.includes("main") || l.includes("Workspaces"))).toBe(true);
  });

  test("--json outputs workspaces and per-app branches", async () => {
    tempDir = await createTempDir();
    const hubPath = join(tempDir.path, "ws");
    const { fs } = createMockFileSystemBackend();
    const { config } = createMockConfigBackend();
    const initCmd = makeInitCommand(fs, config);
    await initCmd.run!({ args: { path: hubPath } } as any);

    const { git } = createMockGitBackend();
    const addCmd = makeAddCommand(git, fs, config);
    const listCmd = makeWorkspaceListCommand(git, fs);

    await addCmd.run!({
      args: { repoNameOrUrl: "https://github.com/org/app", name: "app", hub: hubPath },
    } as any);

    const logs = await withCapturedConsole(() =>
      listCmd.run!({ args: { hub: hubPath, json: true } } as any)
    );

    const parsed = JSON.parse(logs.join(""));
    expect(parsed.workspaces).toHaveLength(1);
    expect(parsed.workspaces[0].name).toBe("main");
    expect(parsed.workspaces[0].apps).toEqual([{ name: "app", branch: expect.any(String) }]);
    // The pre-0.4 name, kept beside `workspaces` for older readers.
    expect(parsed.groups).toEqual(parsed.workspaces);
  });
});

describe("workspace remove command", () => {
  let tempDir: Awaited<ReturnType<typeof createTempDir>>;

  afterEach(async () => {
    if (tempDir) await tempDir.cleanup();
  });

  test("removes workspace", async () => {
    tempDir = await createTempDir();
    const hubPath = join(tempDir.path, "ws");
    const { fs } = createMockFileSystemBackend();
    const { config } = createMockConfigBackend();
    const initCmd = makeInitCommand(fs, config);
    await initCmd.run!({ args: { path: hubPath } } as any);

    const { git } = createMockGitBackend();
    const addCmd = makeAddCommand(git, fs, config);
    const workspaceAddCmd = makeWorkspaceNewCommand(git, selectAll, fs);
    const workspaceRemoveCmd = makeWorkspaceRemoveCommand(git, fs);

    await addCmd.run!({
      args: { repoNameOrUrl: "https://github.com/org/app", name: "app", hub: hubPath },
    } as any);

    await workspaceAddCmd.run!({
      args: { name: "feat-x", hub: hubPath },
    } as any);

    await workspaceRemoveCmd.run!({
      args: { name: "feat-x", hub: hubPath },
    } as any);

    expect(await fs.pathExists(join(hubPath, "workspace", "feat-x"))).toBe(false);
  });

  describe("--delete-branches", () => {
    /** A workspace with apps a, b and c; workspace feat-x holds only the given apps */
    const setup = async (inWorkspace: string[]) => {
      tempDir = await createTempDir();
      const hubPath = join(tempDir.path, "ws");
      const { fs } = createMockFileSystemBackend();
      const { config } = createMockConfigBackend();
      await makeInitCommand(fs, config).run!({ args: { path: hubPath } } as any);
      const { git, calls } = createMockGitBackend();
      for (const app of ["a", "b", "c"]) {
        await makeAddCommand(git, fs, config).run!({
          args: { repoNameOrUrl: `https://github.com/org/${app}`, name: app, hub: hubPath },
        } as any);
      }
      await makeWorkspaceNewCommand(git, selectAll, fs).run!({
        args: { name: "feat-x", apps: inWorkspace.join(","), hub: hubPath },
      } as any);
      return { hubPath, git, fs, calls };
    };

    const remove = (git: any, fs: any, hubPath: string) =>
      withCapturedConsole(() =>
        makeWorkspaceRemoveCommand(git, fs).run!({
          args: { name: "feat-x", deleteBranches: true, hub: hubPath },
        } as any)
      );

    test("leaves apps without the branch out of the report", async () => {
      const { hubPath, git, fs, calls } = await setup(["a"]);
      const out = (await remove(git, fs, hubPath)).join("\n");

      expect(out).toMatch(/Deleted branch 'feat-x' in: a$/m);
      expect(out).not.toContain("Skipped");
      expect(calls.filter((c) => c.method === "deleteBranch")).toHaveLength(1);
    });

    test("says unmerged only for git's not-fully-merged refusal, and gives other reasons as they are", async () => {
      const { hubPath, git, fs } = await setup(["a", "b", "c"]);
      const { GitError } = await import("../../adapters/git-process.ts");
      const failing = {
        ...git,
        deleteBranch: async (cwd: string, branch: string) => {
          if (cwd.endsWith("/a")) return git.deleteBranch(cwd, branch);
          const stderr = cwd.endsWith("/b")
            ? `error: the branch '${branch}' is not fully merged`
            : `error: cannot delete branch '${branch}' used by worktree at '/x'`;
          throw new GitError(["branch", "-d", branch], cwd, 1, stderr);
        },
      };
      const out = (await remove(failing, fs, hubPath)).join("\n");

      expect(out).toContain("Skipped (unmerged changes): b");
      expect(out).toContain("Could not delete branch 'feat-x' in: c (cannot delete branch 'feat-x' used by worktree at '/x')");
    });
  });

  describe("safety", () => {
    /** Hub with apps a, b and c, and workspace feat-x holding the given apps (all by default) */
    const setup = async (inWorkspace = ["a", "b", "c"]) => {
      tempDir = await createTempDir();
      const hubPath = join(tempDir.path, "ws");
      const { fs } = createMockFileSystemBackend();
      const { config } = createMockConfigBackend();
      await makeInitCommand(fs, config).run!({ args: { path: hubPath } } as any);
      const mock = createMockGitBackend();
      for (const app of ["a", "b", "c"]) {
        await makeAddCommand(mock.git, fs, config).run!({
          args: { repoNameOrUrl: `https://github.com/org/${app}`, name: app, hub: hubPath },
        } as any);
      }
      await makeWorkspaceNewCommand(mock.git, selectAll, fs).run!({
        args: { name: "feat-x", apps: inWorkspace.join(","), hub: hubPath },
      } as any);
      const workspacePath = join(hubPath, "workspace", "feat-x");
      const appPath = (app: string) => join(workspacePath, app);
      const bare = (app: string) => join(hubPath, ".bare", app);
      return { hubPath, fs, mock, workspacePath, appPath, bare };
    };

    /**
     * Run `workspace remove feat-x`, returning stdout and stderr (where the
     * refusal goes). `exits`: expect it to exit 1.
     */
    const run = async (git: any, fs: any, args: Record<string, unknown>, exits = false) => {
      const errors: string[] = [];
      const origError = console.error;
      console.error = (...a: unknown[]) => errors.push(a.map(String).join(" "));
      let out: string[] = [];
      try {
        const go = async () => {
          out = await withCapturedConsole(() =>
            makeWorkspaceRemoveCommand(git, fs).run!({ args: { name: "feat-x", ...args } } as any)
          );
        };
        if (exits) await expectsExit(go);
        else await go();
      } finally {
        console.error = origError;
      }
      return { out: out.join("\n"), err: errors.join("\n") };
    };

    const removeCalls = (calls: { method: string; args: unknown[] }[]) =>
      calls.filter((c) => c.method === "worktreeRemove");

    test("refuses when any worktree has uncommitted changes, lists them, and removes nothing", async () => {
      const { hubPath, fs, mock, workspacePath, appPath, bare } = await setup();
      mock.getState(bare("b"))!.statuses.set(appPath("b"), { staged: 1, unstaged: 0, untracked: 2 });
      mock.getState(bare("c"))!.statuses.set(appPath("c"), { staged: 0, unstaged: 3, untracked: 0 });

      const { err } = await run(mock.git, fs, { hub: hubPath }, true);

      expect(err).toContain("uncommitted changes would be lost");
      expect(err).toContain("b: 1 staged, 2 untracked");
      expect(err).toContain("c: 3 unstaged");
      expect(err).not.toContain("a:");
      expect(err).toContain("--force");
      expect(removeCalls(mock.calls)).toHaveLength(0);
      for (const app of ["a", "b", "c"]) expect(await fs.pathExists(appPath(app))).toBe(true);
      expect(await fs.pathExists(workspacePath)).toBe(true);
    });

    test("--force removes dirty worktrees, passing force to git", async () => {
      const { hubPath, fs, mock, workspacePath, appPath, bare } = await setup();
      mock.getState(bare("b"))!.statuses.set(appPath("b"), { staged: 0, unstaged: 1, untracked: 0 });

      await run(mock.git, fs, { hub: hubPath, force: true });

      const calls = removeCalls(mock.calls);
      expect(calls).toHaveLength(3);
      expect(calls.every((c) => (c.args[2] as { force?: boolean }).force === true)).toBe(true);
      expect(await fs.pathExists(workspacePath)).toBe(false);
    });

    test("without --force, git is asked to remove each worktree unforced", async () => {
      const { hubPath, fs, mock } = await setup();
      await run(mock.git, fs, { hub: hubPath });

      const calls = removeCalls(mock.calls);
      expect(calls).toHaveLength(3);
      expect(calls.every((c) => (c.args[2] as { force?: boolean }).force === false)).toBe(true);
    });

    test("stops at the first worktree git won't remove, keeping the rest, the directory and the branches", async () => {
      const { hubPath, fs, mock, workspacePath, appPath } = await setup();
      const failing = {
        ...mock.git,
        worktreeRemove: async (barePath: string, worktreePath: string, options?: { force?: boolean }) => {
          if (worktreePath === appPath("b")) throw new Error("worktree is locked");
          return mock.git.worktreeRemove(barePath, worktreePath, options);
        },
      };

      const { err } = await run(failing, fs, { hub: hubPath, deleteBranches: true }, true);

      expect(err).toContain("Could not remove the b worktree: worktree is locked");
      expect(err).toContain("Already removed: a");
      expect(await fs.pathExists(appPath("a"))).toBe(false);
      expect(await fs.pathExists(appPath("b"))).toBe(true);
      expect(await fs.pathExists(appPath("c"))).toBe(true);
      expect(await fs.pathExists(workspacePath)).toBe(true);
      // c was never attempted, and no branch was touched
      expect(removeCalls(mock.calls).map((c) => c.args[1])).toEqual([appPath("a")]);
      expect(mock.calls.filter((c) => c.method === "deleteBranch")).toHaveLength(0);
    });

    test("deletes jade's metadata file, then the directory once it's empty", async () => {
      const { hubPath, fs, mock, workspacePath } = await setup(["a"]);
      // A subset workspace records which apps it holds
      expect(await readWorkspaceMeta(workspacePath, fs)).not.toBeNull();

      await run(mock.git, fs, { hub: hubPath });

      expect(await readWorkspaceMeta(workspacePath, fs)).toBeNull();
      expect(await fs.pathExists(workspacePath)).toBe(false);
    });

    test("keeps the directory, and says what's in it, when other files remain", async () => {
      const { hubPath, fs, mock, workspacePath } = await setup(["a"]);
      await Bun.write(join(workspacePath, "notes.txt"), "mine\n");

      const { out } = await run(mock.git, fs, { hub: hubPath });

      expect(out).toContain("Kept workspace/feat-x/: it still holds notes.txt");
      expect(await fs.pathExists(join(workspacePath, "notes.txt"))).toBe(true);
      expect(await fs.pathExists(join(workspacePath, "a"))).toBe(false);
      expect(await readWorkspaceMeta(workspacePath, fs)).toBeNull();
    });

    test("a dotfile left at the workspace root also keeps the directory", async () => {
      const { hubPath, fs, mock, workspacePath } = await setup(["a"]);
      await Bun.write(join(workspacePath, ".notes"), "x");

      const { out } = await run(mock.git, fs, { hub: hubPath });

      expect(out).toContain("it still holds .notes");
      expect(await fs.pathExists(join(workspacePath, ".notes"))).toBe(true);
    });

    test("Finder's .DS_Store is junk: deleted like jade's own file, so the directory goes", async () => {
      const { hubPath, fs, mock, workspacePath } = await setup(["a"]);
      await Bun.write(join(workspacePath, ".DS_Store"), "x");

      await run(mock.git, fs, { hub: hubPath });

      expect(await fs.pathExists(workspacePath)).toBe(false);
    });

    test(".DS_Store beside a file of the user's goes, and only the user's file is reported", async () => {
      const { hubPath, fs, mock, workspacePath } = await setup(["a"]);
      await Bun.write(join(workspacePath, ".DS_Store"), "x");
      await Bun.write(join(workspacePath, "notes.txt"), "mine\n");

      const { out } = await run(mock.git, fs, { hub: hubPath });

      expect(out).toContain("it still holds notes.txt");
      expect(out).not.toContain(".DS_Store");
      expect(await fs.pathExists(join(workspacePath, ".DS_Store"))).toBe(false);
    });
  });

  test("prevents removal of main", async () => {
    tempDir = await createTempDir();
    const hubPath = join(tempDir.path, "ws");
    const { fs } = createMockFileSystemBackend();
    const { config } = createMockConfigBackend();
    const initCmd = makeInitCommand(fs, config);
    await initCmd.run!({ args: { path: hubPath } } as any);

    const { git } = createMockGitBackend();
    const workspaceRemoveCmd = makeWorkspaceRemoveCommand(git, fs);

    await expectsExit(() =>
      workspaceRemoveCmd.run!({ args: { name: "main", hub: hubPath } } as any)
    );
  });
});

describe("workspace update command", () => {
  let tempDir: Awaited<ReturnType<typeof createTempDir>>;

  afterEach(async () => {
    if (tempDir) await tempDir.cleanup();
  });

  async function setupWorkspaceWithApp(workspaceName: string) {
    tempDir = await createTempDir();
    const hubPath = join(tempDir.path, "ws");
    const { fs } = createMockFileSystemBackend();
    const { config } = createMockConfigBackend();
    const initCmd = makeInitCommand(fs, config);
    await initCmd.run!({ args: { path: hubPath } } as any);

    const { git, calls } = createMockGitBackend();
    const addCmd = makeAddCommand(git, fs, config);
    const workspaceAddCmd = makeWorkspaceNewCommand(git, selectAll, fs);

    await addCmd.run!({
      args: { repoNameOrUrl: "https://github.com/org/app", name: "app", hub: hubPath },
    } as any);

    if (workspaceName !== "main") {
      await workspaceAddCmd.run!({ args: { name: workspaceName, hub: hubPath } } as any);
    }

    return { hubPath, git, calls, fs, config };
  }

  test("fetches and merges each app's default branch", async () => {
    const { hubPath, git, calls } = await setupWorkspaceWithApp("feat-auth");
    const updateCmd = makeWorkspaceUpdateCommand(git);

    await updateCmd.run!({ args: { group: "feat-auth", hub: hubPath } } as any);

    const methods = calls.map((c) => c.method);
    expect(methods).toContain("fetch");
    expect(methods).toContain("mergeBranch");
  });

  test("reports merged apps", async () => {
    const { hubPath, git } = await setupWorkspaceWithApp("feat-auth");
    const mergingGit = { ...git, mergeBranch: async () => "merged" as const };
    const updateCmd = makeWorkspaceUpdateCommand(mergingGit);

    const logs = await withCapturedConsole(() =>
      updateCmd.run!({ args: { group: "feat-auth", hub: hubPath } } as any)
    );

    expect(logs.some((l) => l.includes("Merged: app"))).toBe(true);
  });

  test("reports apps already up to date", async () => {
    const { hubPath, git } = await setupWorkspaceWithApp("feat-auth");
    const updateCmd = makeWorkspaceUpdateCommand(git);

    const logs = await withCapturedConsole(() =>
      updateCmd.run!({ args: { group: "feat-auth", hub: hubPath } } as any)
    );

    expect(logs.some((l) => l.includes("Already up to date: app"))).toBe(true);
  });

  test("reports a merge conflict without stopping other apps", async () => {
    tempDir = await createTempDir();
    const hubPath = join(tempDir.path, "ws");
    const { fs } = createMockFileSystemBackend();
    const { config } = createMockConfigBackend();
    const initCmd = makeInitCommand(fs, config);
    await initCmd.run!({ args: { path: hubPath } } as any);

    const { git } = createMockGitBackend();
    const addCmd = makeAddCommand(git, fs, config);
    const workspaceAddCmd = makeWorkspaceNewCommand(git, selectAll, fs);

    await addCmd.run!({
      args: { repoNameOrUrl: "https://github.com/org/alpha", name: "alpha", hub: hubPath },
    } as any);
    await addCmd.run!({
      args: { repoNameOrUrl: "https://github.com/org/beta", name: "beta", hub: hubPath },
    } as any);
    await workspaceAddCmd.run!({ args: { name: "feat-conflict", hub: hubPath } } as any);

    const conflictingGit = {
      ...git,
      mergeBranch: async (cwd: string, branch: string) => {
        if (cwd.includes("alpha")) throw new Error("CONFLICT (content): Merge conflict in file.txt");
        return "merged" as const;
      },
    };
    const updateCmd = makeWorkspaceUpdateCommand(conflictingGit, fs, config);

    const logs = await withCapturedConsole(() =>
      updateCmd.run!({ args: { group: "feat-conflict", hub: hubPath } } as any)
    );

    const out = logs.join("\n");
    expect(out).toContain("resolve manually");
    expect(out).toContain("Failed: alpha");
    expect(out).toContain("Merged: beta");
  });

  test("defaults to 'main' when not inside any workspace and none given", async () => {
    const { hubPath, git } = await setupWorkspaceWithApp("main");
    const updateCmd = makeWorkspaceUpdateCommand(git);

    const logs = await withCapturedConsole(() =>
      updateCmd.run!({ args: { hub: hubPath } } as any)
    );

    expect(logs.some((l) => l.includes("Updating workspace 'main'"))).toBe(true);
  });

  test("exits when the requested workspace does not exist", async () => {
    const { hubPath, git } = await setupWorkspaceWithApp("main");
    const updateCmd = makeWorkspaceUpdateCommand(git);

    await expectsExit(() =>
      updateCmd.run!({ args: { group: "does-not-exist", hub: hubPath } } as any)
    );
  });
});

describe("workspace new --from", () => {
  let fx: Awaited<ReturnType<typeof createHubFixture>>;

  afterEach(async () => {
    if (fx) await fx.tempDir.cleanup();
  });

  test("passes the start point to every new branch", async () => {
    fx = await createHubFixture(["api", "web"]);
    fx.mock.getState(fx.barePath("api"))!.branches.add("develop");
    fx.mock.getState(fx.barePath("web"))!.remoteBranches.add("develop");

    await makeWorkspaceNewCommand(fx.mock.git).run!({
      args: { name: "feat", all: true, from: "develop", hub: fx.root },
    } as any);

    const adds = fx.mock.calls.filter((c) => c.method === "worktreeAdd" && c.args[2] === "feat");
    expect(adds.map((c) => c.args[3])).toEqual([{ from: "develop" }, { from: "develop" }]);
  });

  test("an unknown start point skips the app, and exits when nothing was added", async () => {
    fx = await createHubFixture(["api"]);

    await expectsExit(() =>
      makeWorkspaceNewCommand(fx.mock.git).run!({
        args: { name: "feat", all: true, from: "nope", hub: fx.root },
      } as any)
    );
    expect(await realFileSystemBackend.pathExists(join(fx.root, "workspace", "feat"))).toBe(false);
  });
});

describe("workspace new records which apps belong in the workspace", () => {
  let fx: Awaited<ReturnType<typeof createHubFixture>>;

  afterEach(async () => {
    if (fx) await fx.tempDir.cleanup();
  });

  const workspacePath = (name: string) => join(fx.root, "workspace", name);
  const add = (args: Record<string, unknown>, select: SelectAppsFn = selectNone) =>
    makeWorkspaceNewCommand(fx.mock.git, select).run!({ args: { hub: fx.root, ...args } } as any);

  test("--apps with some of the apps writes subset metadata listing them", async () => {
    fx = await createHubFixture(["api", "web", "docs"]);
    await add({ name: "feat", apps: "api" });

    const meta = await readWorkspaceMeta(workspacePath("feat"));
    expect(meta).toEqual({ kind: "subset", branches: { api: "feat" } });
    expect(expectedBranch("feat", "api", meta)).toBe("feat");
    expect(expectedBranch("feat", "web", meta)).toBeNull();
  });

  test("a partial pick at the prompt writes subset metadata too", async () => {
    fx = await createHubFixture(["api", "web"]);
    await add({ name: "feat" }, selectOnly("web"));

    expect(await readWorkspaceMeta(workspacePath("feat"))).toEqual({ kind: "subset", branches: { web: "feat" } });
  });

  test("every app (-a, or --apps naming them all) keeps the default shape", async () => {
    fx = await createHubFixture(["api", "web"]);
    await add({ name: "all", all: true });
    await add({ name: "named", apps: "api,web" });

    expect(await readWorkspaceMeta(workspacePath("all"))).toBeNull();
    expect(await readWorkspaceMeta(workspacePath("named"))).toBeNull();
  });

  test("adding an app later extends the list", async () => {
    fx = await createHubFixture(["api", "web", "docs"]);
    await add({ name: "feat", apps: "api" });
    await add({ name: "feat", apps: "web" });

    expect((await readWorkspaceMeta(workspacePath("feat")))?.branches).toEqual({ api: "feat", web: "feat" });
  });

  test("adding to a workspace without metadata writes none", async () => {
    fx = await createHubFixture(["api", "web"]);
    await realFileSystemBackend.mkdirp(workspacePath("old"));
    await add({ name: "old", apps: "api" });

    expect(await readWorkspaceMeta(workspacePath("old"))).toBeNull();
  });

  test("an app that couldn't be added stays listed, so it still shows as missing", async () => {
    fx = await createHubFixture(["api", "web", "docs"]);
    fx.mock.getState(fx.barePath("api"))!.branches.add("develop");
    await add({ name: "feat", apps: "api,web", from: "develop" });

    expect((await readWorkspaceMeta(workspacePath("feat")))?.branches).toEqual({ api: "feat", web: "feat" });
  });
});

describe("workspace remove --apps", () => {
  let fx: Awaited<ReturnType<typeof createHubFixture>>;

  afterEach(async () => {
    if (fx) await fx.tempDir.cleanup();
  });

  const workspacePath = (name: string) => join(fx.root, "workspace", name);
  const add = (args: Record<string, unknown>) =>
    makeWorkspaceNewCommand(fx.mock.git, selectNone).run!({ args: { hub: fx.root, ...args } } as any);
  const remove = (args: Record<string, unknown>) =>
    makeWorkspaceRemoveCommand(fx.mock.git).run!({ args: { hub: fx.root, name: "feat", ...args } } as any);
  const exists = (path: string) => realFileSystemBackend.pathExists(path);
  const dirty = (app: string) =>
    fx.mock.getState(fx.barePath(app))!.statuses.set(fx.appPath("feat", app), { staged: 0, unstaged: 1, untracked: 0 });

  test("removes only the named apps and drops them from the workspace's subset", async () => {
    fx = await createHubFixture(["api", "web", "docs"]);
    await add({ name: "feat", apps: "api,web" });
    await remove({ apps: "web" });

    expect(await exists(fx.appPath("feat", "web"))).toBe(false);
    expect(await exists(fx.appPath("feat", "api"))).toBe(true);
    expect(await readWorkspaceMeta(workspacePath("feat"))).toEqual({ kind: "subset", branches: { api: "feat" } });
  });

  test("a workspace without metadata becomes a subset of the apps it still holds", async () => {
    fx = await createHubFixture(["api", "web", "docs"]);
    await add({ name: "feat", all: true });
    await remove({ apps: "docs" });

    expect(await readWorkspaceMeta(workspacePath("feat"))).toEqual({
      kind: "subset",
      branches: { api: "feat", web: "feat" },
    });
  });

  test("keeps the workspace's own files", async () => {
    fx = await createHubFixture(["api", "web"]);
    await add({ name: "feat", all: true });
    await realFileSystemBackend.writeFile(join(workspacePath("feat"), "NOTES.md"), "keep\n");
    await remove({ apps: "web" });

    expect(await realFileSystemBackend.readFile(join(workspacePath("feat"), "NOTES.md"))).toBe("keep\n");
  });

  test("refuses, removing nothing, when a named app has uncommitted changes", async () => {
    fx = await createHubFixture(["api", "web", "docs"]);
    await add({ name: "feat", all: true });
    dirty("web");

    await expectsExit(async () => void (await withCapturedConsole(() => remove({ apps: "docs,web" }))));
    expect(await exists(fx.appPath("feat", "web"))).toBe(true);
    expect(await exists(fx.appPath("feat", "docs"))).toBe(true);
    expect(await readWorkspaceMeta(workspacePath("feat"))).toBeNull();
  });

  test("refuses a detached HEAD", async () => {
    fx = await createHubFixture(["api", "web"]);
    await add({ name: "feat", all: true });
    fx.mock.getState(fx.barePath("web"))!.worktrees.set(fx.appPath("feat", "web"), "HEAD");

    await expectsExit(async () => void (await withCapturedConsole(() => remove({ apps: "web" }))));
    expect(await exists(fx.appPath("feat", "web"))).toBe(true);
  });

  test("-f removes a worktree with uncommitted changes", async () => {
    fx = await createHubFixture(["api", "web"]);
    await add({ name: "feat", all: true });
    dirty("web");
    await remove({ apps: "web", force: true });

    expect(await exists(fx.appPath("feat", "web"))).toBe(false);
  });

  test("naming an app listed in the metadata but with no worktree drops the entry", async () => {
    fx = await createHubFixture(["api", "web", "gone"]);
    await add({ name: "feat", all: true });
    await realFileSystemBackend.remove(fx.appPath("feat", "gone"));
    await realFileSystemBackend.writeFile(
      join(workspacePath("feat"), ".jade-group.json"),
      JSON.stringify({ kind: "subset", branches: { api: "feat", web: "feat", gone: "feat" } })
    );
    await remove({ apps: "gone" });

    expect((await readWorkspaceMeta(workspacePath("feat")))?.branches).toEqual({ api: "feat", web: "feat" });
    expect(await exists(fx.appPath("feat", "api"))).toBe(true);
    expect(fx.mock.calls.filter((c) => c.method === "worktreeRemove")).toHaveLength(0);
  });

  test("rejects an unknown app", async () => {
    fx = await createHubFixture(["api", "web"]);
    await add({ name: "feat", all: true });

    await expectsExit(async () => void (await withCapturedConsole(() => remove({ apps: "nope" }))));
    expect(await exists(fx.appPath("feat", "api"))).toBe(true);
  });

  test("refuses to remove every app, pointing at removing the workspace", async () => {
    fx = await createHubFixture(["api", "web"]);
    await add({ name: "feat", all: true });

    await expectsExit(async () => void (await withCapturedConsole(() => remove({ apps: "api,web" }))));
    expect(await exists(fx.appPath("feat", "api"))).toBe(true);
    expect(await exists(workspacePath("feat"))).toBe(true);
  });

  test("-d deletes the workspace's branch in the removed apps only", async () => {
    fx = await createHubFixture(["api", "web"]);
    await add({ name: "feat", all: true });
    await withCapturedConsole(() => remove({ apps: "web", deleteBranches: true }));

    const deletes = fx.mock.calls.filter((c) => c.method === "deleteBranch");
    expect(deletes).toHaveLength(1);
    expect(deletes[0]!.args[0]).toBe(fx.appPath("main", "web"));
  });
});
