import { describe, test, expect, afterEach } from "bun:test";
import { mkdir, symlink } from "fs/promises";
import { join } from "path";
import { $ } from "bun";
import {
  classifyRepo,
  createGitDiscovery,
  detectDefaultBranch,
  parseWorktreeList,
  realGitDiscoveryBackend,
} from "../git-discovery.ts";
import type { GitProcessRunner } from "../git-process.ts";
import { createLocalGitRepo, createTempDir } from "../../test/helpers.ts";

/** A runner that answers from a table keyed by the git arguments, and records every call */
function fakeRunner(answers: Record<string, { stdout?: string; exitCode?: number }>) {
  const calls: { args: string[]; untrusted?: boolean; cwd?: string }[] = [];
  const runner: GitProcessRunner = {
    async run(args, opts) {
      calls.push({ args, untrusted: opts?.untrusted, cwd: opts?.cwd });
      const answer = answers[args.join(" ")] ?? { exitCode: 128 };
      return { stdout: answer.stdout ?? "", stderr: "", exitCode: answer.exitCode ?? 0 };
    },
  };
  return { runner, calls };
}

describe("parseWorktreeList", () => {
  test("keeps detached worktrees, marks the main checkout, flags prunable ones", () => {
    const list = parseWorktreeList(
      [
        "worktree /code/api",
        "HEAD aaa",
        "branch refs/heads/main",
        "",
        "worktree /code/det",
        "HEAD bbb",
        "detached",
        "",
        "worktree /code/login/api",
        "HEAD ccc",
        "branch refs/heads/feature/x",
        "locked",
        "",
        "worktree /code/gone",
        "HEAD ddd",
        "branch refs/heads/gone",
        "prunable gitdir file points to non-existent location",
        "",
      ].join("\n")
    );
    expect(list).toEqual([
      { path: "/code/api", head: "aaa", branch: "main", isMain: true, prunable: false },
      { path: "/code/det", head: "bbb", branch: null, isMain: false, prunable: false },
      { path: "/code/login/api", head: "ccc", branch: "feature/x", isMain: false, prunable: false },
      { path: "/code/gone", head: "ddd", branch: "gone", isMain: false, prunable: true },
    ]);
  });

  test("leaves out the bare entry, and then nothing is the main checkout", () => {
    const list = parseWorktreeList(
      ["worktree /hub/.bare/api", "bare", "", "worktree /hub/main/api", "HEAD aaa", "branch refs/heads/main", ""].join("\n")
    );
    expect(list).toEqual([{ path: "/hub/main/api", head: "aaa", branch: "main", isMain: false, prunable: false }]);
  });

  test("handles output without a trailing blank line, and empty output", () => {
    expect(parseWorktreeList("worktree /a\nHEAD x\nbranch refs/heads/main")).toHaveLength(1);
    expect(parseWorktreeList("")).toEqual([]);
  });
});

describe("classifyRepo with a fake runner", () => {
  const cwd = process.cwd(); // must exist: classify checks the path first

  test("every call runs untrusted and never throws on failure", async () => {
    const { runner, calls } = fakeRunner({
      "rev-parse --is-bare-repository --is-inside-work-tree": { stdout: "false\ntrue\n" },
      "rev-parse --show-toplevel --absolute-git-dir --path-format=absolute --git-common-dir --show-superproject-working-tree":
        { stdout: "/code/login/api\n/code/api/.git/worktrees/api\n/code/api/.git\n" },
      "worktree list --porcelain": { stdout: "worktree /code/api\nHEAD a\nbranch refs/heads/main\n\n" },
    });
    expect(await classifyRepo(cwd, runner)).toEqual({
      kind: "worktree",
      root: "/code/login/api",
      gitDir: "/code/api/.git/worktrees/api",
      commonDir: "/code/api/.git",
      home: "/code/api",
      homeIsBare: false,
    });
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((c) => c.untrusted === true)).toBe(true);
  });

  test("the bare branch, listWorktrees and every default-branch fallback also run untrusted", async () => {
    const { runner, calls } = fakeRunner({
      "rev-parse --is-bare-repository --is-inside-work-tree": { stdout: "true\nfalse\n" },
      "rev-parse --absolute-git-dir": { stdout: "/c/api.git\n" },
      "worktree list --porcelain": { stdout: "worktree /c/api.git\nbare\n\n" },
    });
    const git = createGitDiscovery(runner);
    expect(await git.classify(cwd)).toEqual({ kind: "bare", path: "/c/api.git" });
    expect(await git.listWorktrees("/c/api.git")).toEqual([]);
    expect(await git.defaultBranch("/c/api.git")).toBeNull();
    // origin/HEAD plus four show-ref lookups (main and master, local and on origin).
    expect(calls.filter((c) => c.args[0] === "show-ref")).toHaveLength(4);
    expect(calls.every((c) => c.untrusted === true)).toBe(true);
  });

  test("a clone, a submodule, a bare repo, a .git directory and a non-repo", async () => {
    const probe = "rev-parse --is-bare-repository --is-inside-work-tree";
    const info =
      "rev-parse --show-toplevel --absolute-git-dir --path-format=absolute --git-common-dir --show-superproject-working-tree";

    const clone = fakeRunner({ [probe]: { stdout: "false\ntrue\n" }, [info]: { stdout: "/c/api\n/c/api/.git\n/c/api/.git\n" } });
    expect(await classifyRepo(cwd, clone.runner)).toEqual({ kind: "clone", root: "/c/api", gitDir: "/c/api/.git" });

    const sub = fakeRunner({
      [probe]: { stdout: "false\ntrue\n" },
      [info]: { stdout: "/c/api/lib\n/c/api/.git/modules/lib\n/c/api/.git/modules/lib\n/c/api\n" },
    });
    expect(await classifyRepo(cwd, sub.runner)).toEqual({
      kind: "submodule",
      root: "/c/api/lib",
      gitDir: "/c/api/.git/modules/lib",
      superproject: "/c/api",
    });

    const bare = fakeRunner({ [probe]: { stdout: "true\nfalse\n" }, "rev-parse --absolute-git-dir": { stdout: "/c/api.git\n" } });
    expect(await classifyRepo(cwd, bare.runner)).toEqual({ kind: "bare", path: "/c/api.git" });

    const gitDir = fakeRunner({ [probe]: { stdout: "false\nfalse\n" } });
    expect(await classifyRepo(cwd, gitDir.runner)).toEqual({ kind: "none" });

    const none = fakeRunner({});
    expect(await classifyRepo(cwd, none.runner)).toEqual({ kind: "none" });
  });

  test("a path that doesn't exist is not a repo, without asking git", async () => {
    const { runner, calls } = fakeRunner({});
    expect(await classifyRepo("/definitely/not/here", runner)).toEqual({ kind: "none" });
    expect(calls).toEqual([]);
  });
});

describe("detectDefaultBranch with a fake runner", () => {
  const originHead = "symbolic-ref --quiet --short refs/remotes/origin/HEAD";

  test("origin/HEAD wins", async () => {
    const { runner, calls } = fakeRunner({ [originHead]: { stdout: "origin/trunk\n" } });
    expect(await detectDefaultBranch("/c/api", runner)).toBe("trunk");
    expect(calls.every((c) => c.untrusted && c.cwd === "/c/api")).toBe(true);
  });

  test("then main, then master, locally or on origin", async () => {
    expect(await detectDefaultBranch("/c", fakeRunner({ "show-ref --verify --quiet refs/heads/main": {} }).runner)).toBe("main");
    expect(
      await detectDefaultBranch("/c", fakeRunner({ "show-ref --verify --quiet refs/remotes/origin/master": {} }).runner)
    ).toBe("master");
    expect(
      await detectDefaultBranch(
        "/c",
        fakeRunner({ "show-ref --verify --quiet refs/heads/master": {}, "show-ref --verify --quiet refs/remotes/origin/main": {} }).runner
      )
    ).toBe("main");
  });

  test("null when nothing fits", async () => {
    expect(await detectDefaultBranch("/c", fakeRunner({}).runner)).toBeNull();
  });
});

describe("discovery against real repos", () => {
  let tempDir: Awaited<ReturnType<typeof createTempDir>>;
  afterEach(async () => {
    await tempDir?.cleanup();
  });

  test("classifies a clone, its linked worktrees, a bare repo, a submodule and a plain folder", async () => {
    tempDir = await createTempDir();
    const root = tempDir.path;
    const upstream = await createLocalGitRepo(join(root, "upstream"));
    await $`git branch -M main`.cwd(upstream).quiet();
    const api = join(root, "code", "api");
    await $`git clone -q ${upstream} ${api}`.quiet();
    await $`git worktree add -q -b login ${join(root, "code", "login", "api")}`.cwd(api).quiet();
    await $`git worktree add -q --detach ${join(root, "code", "det")}`.cwd(api).quiet();
    await $`git clone -q --bare ${upstream} ${join(root, "api.git")}`.quiet();
    await $`git -c protocol.file.allow=always submodule add -q ${upstream} lib`.cwd(api).quiet();
    await mkdir(join(root, "plain"));

    const git = realGitDiscoveryBackend;
    expect(await git.classify(join(api, "lib"))).toMatchObject({ kind: "submodule", root: join(api, "lib"), superproject: api });
    expect(await git.classify(api)).toMatchObject({ kind: "clone", root: api });
    expect(await git.classify(join(root, "code", "login", "api"))).toMatchObject({
      kind: "worktree",
      root: join(root, "code", "login", "api"),
      home: api,
      homeIsBare: false,
    });
    expect(await git.classify(join(root, "api.git"))).toEqual({ kind: "bare", path: join(root, "api.git") });
    expect(await git.classify(join(api, ".git"))).toEqual({ kind: "none" });
    expect(await git.classify(join(root, "plain"))).toEqual({ kind: "none" });

    const worktrees = await git.listWorktrees(api);
    expect(worktrees.map((w) => [w.path, w.branch, w.isMain])).toEqual([
      [api, "main", true],
      [join(root, "code", "det"), null, false],
      [join(root, "code", "login", "api"), "login", false],
    ]);

    // A worktree of a bare repo knows its home is bare.
    await $`git worktree add -q ${join(root, "bare-wt")} main`.cwd(join(root, "api.git")).quiet();
    expect(await git.classify(join(root, "bare-wt"))).toMatchObject({ kind: "worktree", home: join(root, "api.git"), homeIsBare: true });
    expect((await git.listWorktrees(join(root, "api.git"))).map((w) => w.path)).toEqual([join(root, "bare-wt")]);
  });

  test("default branch: origin/HEAD over whatever the clone has checked out", async () => {
    tempDir = await createTempDir();
    const upstream = await createLocalGitRepo(join(tempDir.path, "upstream"));
    await $`git branch -M trunk`.cwd(upstream).quiet();
    const clone = join(tempDir.path, "clone");
    await $`git clone -q ${upstream} ${clone}`.quiet();
    await $`git checkout -q -b feature`.cwd(clone).quiet();
    expect(await realGitDiscoveryBackend.defaultBranch(clone)).toBe("trunk");

    // No origin at all: main, then master.
    const local = await createLocalGitRepo(join(tempDir.path, "local"));
    await $`git branch -M master`.cwd(local).quiet();
    expect(await realGitDiscoveryBackend.defaultBranch(local)).toBe("master");
    await $`git branch -M other`.cwd(local).quiet();
    expect(await realGitDiscoveryBackend.defaultBranch(local)).toBeNull();
  });

  test("canonical resolves symlinks and leaves a missing path as it is", async () => {
    tempDir = await createTempDir();
    await mkdir(join(tempDir.path, "real"));
    await symlink(join(tempDir.path, "real"), join(tempDir.path, "link"));
    const git = createGitDiscovery();
    expect(await git.canonical(join(tempDir.path, "link"))).toBe(join(tempDir.path, "real"));
    expect(await git.canonical("/no/such/place")).toBe("/no/such/place");
  });
});
