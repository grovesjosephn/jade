import { describe, test, expect, afterEach } from "bun:test";
import { existsSync, readFileSync } from "fs";
import { mkdir, writeFile } from "fs/promises";
import { join } from "path";
import { $ } from "bun";
import { makeForkCommand, type SelectReposFn } from "../fork.ts";
import { makeWorkspaceNewCommand } from "../workspace/new.ts";
import initCommand from "../init.ts";
import { createLocalGitRepo, createTempDir, expectsExit, type TempDir } from "../../test/helpers.ts";
import { readStandaloneMeta, readWorkspaceMeta } from "../../core/workspace-meta.ts";
import { realGitBackend, type GitBackend } from "../../adapters/git-backend.ts";
import { realFileSystemBackend } from "../../adapters/fs-backend.ts";
import { realMoveWorkBackend, type MoveWorkBackend } from "../../adapters/git-move-work.ts";
import { forkWorkspace, planStandaloneFork, type ForkPlan } from "../../core/workspace-fork.ts";
import type { Home } from "../../core/context.ts";

const out = async (cwd: string, ...args: string[]) => (await $`git ${args}`.cwd(cwd).quiet()).stdout.toString().trim();

/** A normal clone of a local upstream, on `main`, with one commit and `*.log` and `.env` ignored */
async function clone(root: string, name: string): Promise<string> {
  const upstream = await createLocalGitRepo(join(root, "upstream", name));
  await $`git branch -M main`.cwd(upstream).quiet();
  await writeFile(join(upstream, ".gitignore"), "*.log\n.env\n");
  await $`git add .gitignore && git commit -q -m ignore`.cwd(upstream).quiet();
  const path = join(root, "code", name);
  await $`git clone -q ${upstream} ${path}`.quiet();
  await $`git config user.email t@t && git config user.name T`.cwd(path).quiet();
  return path;
}

/** Staged, unstaged and untracked work, plus an ignored file */
async function makeWork(dir: string): Promise<void> {
  await writeFile(join(dir, "README.md"), "staged\n");
  await $`git add README.md`.cwd(dir).quiet();
  await writeFile(join(dir, "README.md"), "staged\nunstaged\n");
  await mkdir(join(dir, "src"), { recursive: true });
  await writeFile(join(dir, "src", "new.ts"), "new\n");
  await writeFile(join(dir, "debug.log"), "ignored\n");
  // Ignored, inside an untracked directory: git must leave it, not delete it with the directory.
  await writeFile(join(dir, "src", "keep.log"), "ignored too\n");
}

function forkCmd(cwd: string, opts: { selectRepos?: SelectReposFn; git?: GitBackend; mover?: MoveWorkBackend } = {}) {
  const cds: string[] = [];
  const cmd = makeForkCommand({ cwd, requestCd: (p) => cds.push(p), ...opts });
  return { run: (args: Record<string, unknown>) => cmd.run!({ args: { all: false, ...args } } as any), cds };
}

describe("jade fork before the hub", () => {
  let tmp: TempDir;
  afterEach(async () => {
    await tmp?.cleanup();
  });

  test("in a clone: a sibling workspace at the clone's HEAD, with the uncommitted work moved and the clone left clean", async () => {
    tmp = await createTempDir();
    const api = await clone(tmp.path, "api");
    await $`git checkout -q -b wip`.cwd(api).quiet();
    await writeFile(join(api, "wip.txt"), "wip\n");
    await $`git add wip.txt && git commit -q -m wip`.cwd(api).quiet();
    await makeWork(api);
    await writeFile(join(api, ".env"), "SECRET=1\n");
    const head = await out(api, "rev-parse", "HEAD");

    const { run, cds } = forkCmd(join(api, "src"));
    await run({ name: "login" });

    const wt = join(tmp.path, "code", "login", "api");
    expect(await out(wt, "rev-parse", "--abbrev-ref", "HEAD")).toBe("login");
    expect(await out(wt, "rev-parse", "HEAD")).toBe(head);
    // Staged stays staged, unstaged stays unstaged, untracked comes along.
    expect(await out(wt, "diff", "--cached", "--name-only")).toBe("README.md");
    expect(await out(wt, "show", ":README.md")).toBe("staged");
    expect(readFileSync(join(wt, "README.md"), "utf8")).toBe("staged\nunstaged\n");
    expect(readFileSync(join(wt, "src", "new.ts"), "utf8")).toBe("new\n");
    // Ignored files stay behind; .env is copied as for `jade new`.
    expect(existsSync(join(wt, "debug.log"))).toBe(false);
    expect(existsSync(join(api, "debug.log"))).toBe(true);
    expect(readFileSync(join(api, "src", "keep.log"), "utf8")).toBe("ignored too\n");
    expect(existsSync(join(wt, "src", "keep.log"))).toBe(false);
    expect(readFileSync(join(wt, ".env"), "utf8")).toBe("SECRET=1\n");

    // The source is clean, on its branch, and no stash entry is left over.
    expect(await out(api, "status", "--porcelain")).toBe("");
    expect(await out(api, "rev-parse", "--abbrev-ref", "HEAD")).toBe("wip");
    expect(await out(api, "stash", "list")).toBe("");

    expect(await readStandaloneMeta(join(tmp.path, "code", "login"), realFileSystemBackend)).toMatchObject({
      kind: "standalone",
      name: "login",
      branches: { api: "login" },
    });
    // Lands in the same place it started from, inside the fork.
    expect(cds).toEqual([join(wt, "src")]);
  });

  test("the person's own stash entries are left as they were", async () => {
    tmp = await createTempDir();
    const api = await clone(tmp.path, "api");
    await writeFile(join(api, "README.md"), "mine\n");
    await $`git stash push -q -m mine`.cwd(api).quiet();
    const before = await out(api, "stash", "list", "--format=%H %s");
    await makeWork(api);

    await forkCmd(api).run({ name: "login" });

    expect(await out(api, "stash", "list", "--format=%H %s")).toBe(before);
    expect(readFileSync(join(tmp.path, "code", "login", "api", "README.md"), "utf8")).toBe("staged\nunstaged\n");
  });

  test("a clean clone forks without moving anything", async () => {
    tmp = await createTempDir();
    const api = await clone(tmp.path, "api");
    const { run, cds } = forkCmd(api);
    await run({ name: "login" });
    const wt = join(tmp.path, "code", "login", "api");
    expect(await out(wt, "rev-parse", "HEAD")).toBe(await out(api, "rev-parse", "HEAD"));
    expect(await out(wt, "status", "--porcelain")).toBe("");
    expect(cds).toEqual([wt]);
  });

  test("a detached HEAD forks from its commit", async () => {
    tmp = await createTempDir();
    const api = await clone(tmp.path, "api");
    await $`git checkout -q --detach HEAD~1`.cwd(api).quiet();
    const head = await out(api, "rev-parse", "HEAD");
    await forkCmd(api).run({ name: "login" });
    expect(await out(join(tmp.path, "code", "login", "api"), "rev-parse", "HEAD")).toBe(head);
  });

  test("refuses a name whose branch already exists, and changes nothing", async () => {
    tmp = await createTempDir();
    const api = await clone(tmp.path, "api");
    await $`git branch login`.cwd(api).quiet();
    await makeWork(api);
    const before = await out(api, "status", "--porcelain");

    await expectsExit(() => forkCmd(api).run({ name: "login" }));
    expect(existsSync(join(tmp.path, "code", "login"))).toBe(false);
    expect(await out(api, "status", "--porcelain")).toBe(before);
  });

  test("refuses a fresh git init (no commits) with the reason and the fix, and changes nothing", async () => {
    tmp = await createTempDir();
    const jay = join(tmp.path, "code", "jay");
    await mkdir(jay, { recursive: true });
    await $`git init -q -b main`.cwd(jay).quiet();
    await writeFile(join(jay, "notes.txt"), "untracked\n");

    const home: Home = { name: "jay", path: jay, defaultBranch: null, empty: true };
    const planned = await planStandaloneFork("login", [{ name: "jay", source: jay, home }], realFileSystemBackend);
    if (!planned.ok) throw new Error(planned.reason);
    const result = await forkWorkspace(planned.plan, realGitBackend, realMoveWorkBackend, realFileSystemBackend);
    expect(result).toMatchObject({ ok: false, undone: true });
    if (result.ok) return;
    expect(result.diagnostics?.map((d) => d.code)).toEqual(["JADE_E001"]);
    expect(result.reason).toContain("jay has no commits yet");
    expect(result.reason).toContain(`git -C ${jay} commit --allow-empty`);

    await expectsExit(() => forkCmd(jay).run({ name: "login" }));
    expect(existsSync(join(tmp.path, "code", "login"))).toBe(false);
    expect(readFileSync(join(jay, "notes.txt"), "utf8")).toBe("untracked\n");
  });

  test("refuses a clone in the middle of a merge", async () => {
    tmp = await createTempDir();
    const api = await clone(tmp.path, "api");
    await $`git checkout -q -b other`.cwd(api).quiet();
    await writeFile(join(api, "README.md"), "other\n");
    await $`git commit -q -am other && git checkout -q main`.cwd(api).quiet();
    await writeFile(join(api, "README.md"), "main\n");
    await $`git commit -q -am main`.cwd(api).quiet();
    await $`git merge other`.cwd(api).quiet().nothrow();

    await expectsExit(() => forkCmd(api).run({ name: "login" }));
    expect(existsSync(join(tmp.path, "code", "login"))).toBe(false);
    expect(await out(api, "rev-parse", "-q", "--verify", "MERGE_HEAD")).not.toBe("");
  });

  test("refuses a directory that already exists", async () => {
    tmp = await createTempDir();
    const api = await clone(tmp.path, "api");
    await mkdir(join(tmp.path, "code", "login"));
    await expectsExit(() => forkCmd(api).run({ name: "login" }));
    expect(await out(api, "branch", "--list", "login")).toBe("");
  });

  test("inside a jade workspace: forks its worktrees, not the home clone", async () => {
    tmp = await createTempDir();
    const api = await clone(tmp.path, "api");
    await writeFile(join(api, "home-only.txt"), "stays\n");
    const newCmd = makeWorkspaceNewCommand(undefined, undefined, undefined, { cwd: api, requestCd: () => {} });
    await newCmd.run!({ args: { name: "a", all: false } } as any);

    const a = join(tmp.path, "code", "a", "api");
    await writeFile(join(api, ".env"), "FROM=home\n");
    await writeFile(join(a, ".env"), "FROM=a\n");
    await writeFile(join(a, "on-a.txt"), "a\n");
    await $`git add on-a.txt && git commit -q -m on-a`.cwd(a).quiet();
    await writeFile(join(a, "README.md"), "edited in a\n");

    await forkCmd(a).run({ name: "b" });

    const b = join(tmp.path, "code", "b", "api");
    expect(await out(b, "rev-parse", "HEAD")).toBe(await out(a, "rev-parse", "HEAD"));
    expect(readFileSync(join(b, "README.md"), "utf8")).toBe("edited in a\n");
    expect(existsSync(join(b, "home-only.txt"))).toBe(false);
    // .env from the worktree forked from, not the home clone.
    expect(readFileSync(join(b, ".env"), "utf8")).toBe("FROM=a\n");
    expect(await out(a, "status", "--porcelain")).toBe("");
    // The home clone is untouched.
    expect(existsSync(join(api, "home-only.txt"))).toBe(true);
    expect(await out(api, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
  });

  test("in a folder of clones: asks which repos, and forks each from its own checkout", async () => {
    tmp = await createTempDir();
    const api = await clone(tmp.path, "api");
    const web = await clone(tmp.path, "web");
    await $`git checkout -q -b feature`.cwd(web).quiet();
    await writeFile(join(web, "README.md"), "web work\n");

    const asked: string[][] = [];
    const { run, cds } = forkCmd(join(tmp.path, "code"), {
      selectRepos: async (repos) => {
        asked.push(repos);
        return ["web"];
      },
    });
    await run({ name: "x" });

    expect(asked).toEqual([["api", "web"]]);
    const wt = join(tmp.path, "code", "x", "web");
    expect(await out(wt, "rev-parse", "HEAD")).toBe(await out(web, "rev-parse", "HEAD"));
    expect(readFileSync(join(wt, "README.md"), "utf8")).toBe("web work\n");
    expect(existsSync(join(tmp.path, "code", "x", "api"))).toBe(false);
    expect(await out(api, "branch", "--list", "x")).toBe("");
    expect(cds).toEqual([join(tmp.path, "code", "x")]);
  });

  test("--apps picks repos by name", async () => {
    tmp = await createTempDir();
    await clone(tmp.path, "api");
    await clone(tmp.path, "web");
    await forkCmd(join(tmp.path, "code")).run({ name: "x", apps: "api,web" });
    expect(existsSync(join(tmp.path, "code", "x", "api"))).toBe(true);
    expect(existsSync(join(tmp.path, "code", "x", "web"))).toBe(true);
    await expectsExit(() => forkCmd(join(tmp.path, "code")).run({ name: "y", apps: "nope" }));
  });
});

describe("forkWorkspace failures", () => {
  let tmp: TempDir;
  afterEach(async () => {
    await tmp?.cleanup();
  });

  async function plan(name: string, homes: string[]): Promise<ForkPlan> {
    const apps = homes.map((path) => {
      const home: Home = { name: path.split("/").pop()!, path, defaultBranch: "main" };
      return { name: home.name, source: path, home };
    });
    const planned = await planStandaloneFork(name, apps, realFileSystemBackend);
    if (!planned.ok) throw new Error(planned.reason);
    return planned.plan;
  }

  test.each([false, true])("work returns to the source when fork apply fails (drop throws %s)", async (dropThrows) => {
    tmp = await createTempDir();
    const api = await clone(tmp.path, "api");
    await makeWork(api);
    const p = await plan("login", [api]);
    const dest = p.apps[0]!.dest;
    const mover: MoveWorkBackend = {
      ...realMoveWorkBackend,
      dropStash: async (checkout, stash) => {
        if (dropThrows) throw new Error("cleanup failed");
        return realMoveWorkBackend.dropStash(checkout, stash);
      },
      applyStash: async (checkout, stash) => {
        if (checkout === dest) throw new Error("boom");
        return realMoveWorkBackend.applyStash(checkout, stash);
      },
    };

    const result = await forkWorkspace(p, realGitBackend, mover, realFileSystemBackend);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.apps[0]!.work).toMatchObject({ kind: "restored" });
    // Back where it was, staged as staged, even if cleanup failed.
    expect(await out(api, "show", ":README.md")).toBe("staged");
    expect(readFileSync(join(api, "README.md"), "utf8")).toBe("staged\nunstaged\n");
    expect(existsSync(join(api, "src", "new.ts"))).toBe(true);
    const stashes = await out(api, "stash", "list");
    if (dropThrows) expect(stashes).toContain("jade fork login");
    else expect(stashes).toBe("");
    expect(await out(dest, "status", "--porcelain")).toBe("");
  });

  test("when one worktree can't be made, the ones already made are removed and the sources untouched", async () => {
    tmp = await createTempDir();
    const api = await clone(tmp.path, "api");
    const web = await clone(tmp.path, "web");
    await makeWork(api);
    const p = await plan("login", [api, web]);
    const git: GitBackend = {
      ...realGitBackend,
      worktreeAdd: async (repo, path, branch, options) => {
        if (repo === web) throw new Error("no room");
        return realGitBackend.worktreeAdd(repo, path, branch, options);
      },
    };

    const result = await forkWorkspace(p, git, realMoveWorkBackend, realFileSystemBackend);
    expect(result).toMatchObject({ ok: false });
    expect(existsSync(p.path)).toBe(false);
    expect(await out(api, "branch", "--list", "login")).toBe("");
    expect(await out(api, "worktree", "list")).not.toContain("login");
    expect(readFileSync(join(api, "README.md"), "utf8")).toBe("staged\nunstaged\n");
  });
});

describe("jade fork in a hub", () => {
  let tmp: TempDir;
  afterEach(async () => {
    await tmp?.cleanup();
  });

  /** A real hub with two apps, api and web, in main/ and in workspace/foo/ */
  async function hub(): Promise<string> {
    tmp = await createTempDir();
    const root = join(tmp.path, "hub");
    await initCommand.run!({ args: { path: root } } as any);
    for (const app of ["api", "web"]) {
      const upstream = await createLocalGitRepo(join(tmp.path, "upstream", app));
      await $`git branch -M main`.cwd(upstream).quiet();
      const bare = join(root, ".bare", app);
      await $`git clone -q --bare ${upstream} ${bare}`.quiet();
      await $`git config user.email t@t && git config user.name T`.cwd(bare).quiet();
      await $`git worktree add -q ${join(root, "main", app)} main`.cwd(bare).quiet();
      await $`git worktree add -q -b foo ${join(root, "workspace", "foo", app)} main`.cwd(bare).quiet();
    }
    return root;
  }

  const noPrompt: SelectReposFn = async () => {
    throw new Error("should not prompt");
  };

  test("from a feature workspace: every app, no prompt, at its HEAD, with the work moved", async () => {
    const root = await hub();
    const foo = join(root, "workspace", "foo", "api");
    await writeFile(join(foo, "f.txt"), "f\n");
    await $`git add f.txt && git commit -q -m f`.cwd(foo).quiet();
    await writeFile(join(foo, "README.md"), "foo work\n");

    const { run, cds } = forkCmd(foo, { selectRepos: noPrompt });
    await run({ name: "bar" });
    expect(existsSync(join(root, "workspace", "bar", "web"))).toBe(true);

    const bar = join(root, "workspace", "bar", "api");
    expect(await out(bar, "rev-parse", "--abbrev-ref", "HEAD")).toBe("bar");
    expect(await out(bar, "rev-parse", "HEAD")).toBe(await out(foo, "rev-parse", "HEAD"));
    expect(readFileSync(join(bar, "README.md"), "utf8")).toBe("foo work\n");
    expect(await out(foo, "status", "--porcelain")).toBe("");
    expect(await out(foo, "rev-parse", "--abbrev-ref", "HEAD")).toBe("foo");
    // Every app of the hub: no subset metadata needed.
    expect(await readWorkspaceMeta(join(root, "workspace", "bar"), realFileSystemBackend)).toBeNull();
    expect(cds).toEqual([bar]);
  });

  test("from main/: asks which apps (as jade new does), and moves the work off the default branch", async () => {
    const root = await hub();
    const main = join(root, "main", "api");
    await writeFile(join(main, "README.md"), "oops, on main\n");
    const asked: string[][] = [];
    await forkCmd(main, {
      selectRepos: async (apps) => {
        asked.push(apps);
        return ["api"];
      },
    }).run({ name: "fix" });

    expect(asked).toEqual([["api", "web"]]);
    expect(readFileSync(join(root, "workspace", "fix", "api", "README.md"), "utf8")).toBe("oops, on main\n");
    expect(existsSync(join(root, "workspace", "fix", "web"))).toBe(false);
    expect(await out(main, "status", "--porcelain")).toBe("");
    // Only some of the hub's apps: recorded as a subset.
    expect(await readWorkspaceMeta(join(root, "workspace", "fix"), realFileSystemBackend)).toMatchObject({
      kind: "subset",
      branches: { api: "fix" },
    });
  });

  test("from main/: -a and --apps skip the prompt; a cancelled pick changes nothing", async () => {
    const root = await hub();
    const main = join(root, "main", "api");
    await forkCmd(main, { selectRepos: noPrompt }).run({ name: "every", all: true });
    expect(existsSync(join(root, "workspace", "every", "web"))).toBe(true);
    await forkCmd(main, { selectRepos: noPrompt }).run({ name: "one", apps: "web" });
    expect(existsSync(join(root, "workspace", "one", "web"))).toBe(true);
    expect(existsSync(join(root, "workspace", "one", "api"))).toBe(false);

    await expectsExit(() => forkCmd(main, { selectRepos: async () => [] }).run({ name: "none" }));
    expect(existsSync(join(root, "workspace", "none"))).toBe(false);
  });

  test(".env comes from the worktree forked from, else from the hub's stored copy", async () => {
    const root = await hub();
    await mkdir(join(root, ".env", "api", "pkg"), { recursive: true });
    await writeFile(join(root, ".env", "api", ".env"), "FROM=store\n");
    await writeFile(join(root, ".env", "api", "pkg", ".env"), "NESTED=store\n");
    const foo = join(root, "workspace", "foo", "api");
    // Ignored, as in a real app, so it's copied rather than moved as untracked work.
    await $`sh -c 'echo .env >> "$(git rev-parse --git-path info/exclude)"'`.cwd(foo).quiet();
    await writeFile(join(foo, ".env"), "FROM=foo\n");

    await forkCmd(foo, { selectRepos: noPrompt }).run({ name: "bar", apps: "api" });

    const bar = join(root, "workspace", "bar", "api");
    expect(readFileSync(join(bar, ".env"), "utf8")).toBe("FROM=foo\n");
    expect(readFileSync(join(bar, "pkg", ".env"), "utf8")).toBe("NESTED=store\n");
  });

  test("refuses at the hub's top level, and the names main and the current workspace", async () => {
    const root = await hub();
    await expectsExit(() => forkCmd(root).run({ name: "bar" }));
    await expectsExit(() => forkCmd(join(root, "workspace", "foo", "api")).run({ name: "main" }));
    await expectsExit(() => forkCmd(join(root, "workspace", "foo", "api")).run({ name: "foo" }));
    expect(existsSync(join(root, "workspace", "bar"))).toBe(false);
  });
});
