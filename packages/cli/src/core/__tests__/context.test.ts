import { describe, test, expect, afterEach } from "bun:test";
import { mkdir, symlink, writeFile } from "fs/promises";
import { join } from "path";
import { $ } from "bun";
import {
  resolveContext,
  type Home,
  type JadeContext,
  type PreHubContext,
  type Stage,
  type StandaloneApp,
  type StandaloneWorkspace,
  type UnmanagedWorktree,
} from "../context.ts";
import { writeWorkspaceMeta } from "../workspace-meta.ts";
import { createMockFileSystemBackend } from "../../test/mock-filesystem-backend.ts";
import { createMockGitDiscovery, type FakeRepo } from "../../test/mock-git-discovery.ts";
import { createLocalGitRepo, createTempDir } from "../../test/helpers.ts";

// A root that doesn't exist on disk, so the mock filesystem never falls back to real files.
const V = "/jade-virtual-context-test";
const code = `${V}/code`;

/** Build a virtual tree: clones get a `.git` dir, workspaces a standalone marker */
async function world(opts: {
  clones?: string[];
  dirs?: string[];
  markers?: Record<string, Record<string, string>>;
  files?: Record<string, string>;
}) {
  const { fs } = createMockFileSystemBackend();
  for (const clone of opts.clones ?? []) await fs.mkdirp(`${clone}/.git`);
  for (const dir of opts.dirs ?? []) await fs.mkdirp(dir);
  for (const [dir, branches] of Object.entries(opts.markers ?? {})) {
    await fs.mkdirp(dir);
    await writeWorkspaceMeta(dir, { kind: "standalone", name: dir.split("/").pop(), branches }, fs);
    for (const app of Object.keys(branches)) await fs.mkdirp(`${dir}/${app}`);
  }
  for (const [path, contents] of Object.entries(opts.files ?? {})) await fs.writeFile(path, contents);
  return fs;
}

function preHub(ctx: JadeContext): PreHubContext {
  if (ctx.stage === "hub" || ctx.stage === "none") throw new Error(`expected a pre-hub stage, got ${ctx.stage}`);
  return ctx;
}

describe("resolveContext: rule 1, the hub", () => {
  test("a hub above the current directory wins, without running git", async () => {
    const fs = await world({ dirs: [`${V}/hub/.bare/api`, `${V}/hub/workspace/feat/api/src`] });
    const { git, calls } = createMockGitDiscovery([]);
    expect(await resolveContext(`${V}/hub/workspace/feat/api/src`, { fs, git })).toEqual({
      stage: "hub",
      hub: `${V}/hub`,
      workspace: "feat",
    });
    expect(await resolveContext(`${V}/hub`, { fs, git })).toEqual({ stage: "hub", hub: `${V}/hub`, workspace: null });
    expect(calls).toEqual([]);
  });

  test("a hub wins even over a standalone marker below it", async () => {
    const fs = await world({ dirs: [`${V}/hub/.bare`], markers: { [`${V}/hub/odd`]: { api: "odd" } } });
    const { git } = createMockGitDiscovery([]);
    expect((await resolveContext(`${V}/hub/odd/api`, { fs, git })).stage).toBe("hub");
  });
});

describe("resolveContext: solo and parallel from a clone (rule 3)", () => {
  test("a clone with no workspaces is solo", async () => {
    const fs = await world({ clones: [`${code}/api`] });
    const { git } = createMockGitDiscovery([{ path: `${code}/api`, defaultBranch: "trunk" }]);
    const ctx = preHub(await resolveContext(`${code}/api/src`, { fs, git }));
    expect(ctx).toEqual({
      stage: "solo",
      homes: [{ name: "api", path: `${code}/api`, defaultBranch: "trunk" }],
      currentHome: `${code}/api`,
      current: null,
      workspaces: [],
      unmanaged: [],
    });
  });

  test("hand-made worktrees (detached ones too) are unmanaged and don't make it parallel", async () => {
    const fs = await world({ clones: [`${code}/api`], dirs: [`${code}/hotfix`, `${code}/det`] });
    const { git } = createMockGitDiscovery([
      {
        path: `${code}/api`,
        worktrees: [
          { path: `${code}/hotfix`, branch: "hotfix" },
          { path: `${code}/det`, branch: null },
          { path: `${code}/gone`, branch: "gone", prunable: true },
        ],
      },
    ]);
    const ctx = preHub(await resolveContext(`${code}/api`, { fs, git }));
    expect(ctx.stage).toBe("solo");
    expect(ctx.unmanaged.map((u) => [u.path, u.branch, u.home])).toEqual([
      [`${code}/det`, null, `${code}/api`],
      [`${code}/hotfix`, "hotfix", `${code}/api`],
    ]);
  });

  test("a clone with a jade workspace is parallel", async () => {
    const fs = await world({ clones: [`${code}/api`], markers: { [`${code}/login`]: { api: "login" } } });
    const { git } = createMockGitDiscovery([{ path: `${code}/api`, worktrees: [{ path: `${code}/login/api`, branch: "login" }] }]);
    const ctx = preHub(await resolveContext(`${code}/api`, { fs, git }));
    expect(ctx.stage).toBe("parallel");
    expect(ctx.workspaces).toEqual([
      { name: "login", path: `${code}/login`, apps: [{ name: "api", path: `${code}/login/api`, branch: "login", home: `${code}/api` }] },
    ]);
    expect(ctx.unmanaged).toEqual([]);
    expect(ctx.current).toBeNull();
  });

  test("a worktree in a marked directory that the marker doesn't list stays unmanaged", async () => {
    const fs = await world({ clones: [`${code}/api`], markers: { [`${code}/login`]: { api: "login" } }, dirs: [`${code}/login/extra`] });
    const { git } = createMockGitDiscovery([
      {
        path: `${code}/api`,
        worktrees: [
          { path: `${code}/login/api`, branch: "login" },
          { path: `${code}/login/extra`, branch: "extra" },
        ],
      },
    ]);
    const ctx = preHub(await resolveContext(`${code}/api`, { fs, git }));
    expect(ctx.unmanaged.map((u) => u.path)).toEqual([`${code}/login/extra`]);
  });

  test("a hand-made worktree inside another home's jade workspace still connects that workspace", async () => {
    // login's marker lists only web, but someone added an api worktree in it by hand.
    const fs = await world({
      clones: [`${code}/api`, `${code}/web`],
      markers: { [`${code}/login`]: { web: "login" } },
      dirs: [`${code}/login/api`],
    });
    const { git } = createMockGitDiscovery([
      { path: `${code}/api`, worktrees: [{ path: `${code}/login/api`, branch: "mine" }] },
      { path: `${code}/web`, worktrees: [{ path: `${code}/login/web`, branch: "login" }] },
    ]);
    const ctx = preHub(await resolveContext(`${code}/api`, { fs, git }));
    // The api worktree's directory carries a marker, so the workspace and its homes are in view (rule 3,
    // read literally), but jade didn't record the api worktree, so it stays unmanaged.
    expect(ctx.stage).toBe("multi");
    expect(ctx.homes.map((h: Home) => h.name)).toEqual(["api", "web"]);
    expect(ctx.workspaces.map((w: StandaloneWorkspace) => w.apps.map((a: StandaloneApp) => a.name))).toEqual([["web"]]);
    expect(ctx.unmanaged.map((u: UnmanagedWorktree) => u.path)).toEqual([`${code}/login/api`]);
    const stages: Stage[] = ["hub", "parallel", "multi", "solo", "folder", "none"];
    expect(stages).toContain(ctx.stage);
  });

  test("inside a hand-made worktree, the context is its home's", async () => {
    const fs = await world({ clones: [`${code}/api`], dirs: [`${code}/hotfix`], markers: { [`${code}/login`]: { api: "login" } } });
    const { git } = createMockGitDiscovery([
      {
        path: `${code}/api`,
        worktrees: [
          { path: `${code}/hotfix`, branch: "hotfix" },
          { path: `${code}/login/api`, branch: "login" },
        ],
      },
    ]);
    const ctx = preHub(await resolveContext(`${code}/hotfix`, { fs, git }));
    expect(ctx.stage).toBe("parallel");
    expect(ctx.currentHome).toBe(`${code}/api`);
    expect(ctx.current).toBeNull();
  });

  test("inside a submodule, the context is the superproject's clone", async () => {
    const fs = await world({ clones: [`${code}/api`], dirs: [`${code}/api/lib`] });
    const { git } = createMockGitDiscovery([{ path: `${code}/api` }], {
      submodules: [{ root: `${code}/api/lib`, superproject: `${code}/api` }],
    });
    const ctx = preHub(await resolveContext(`${code}/api/lib`, { fs, git }));
    expect(ctx.stage).toBe("solo");
    expect(ctx.currentHome).toBe(`${code}/api`);
  });

  test("a worktree of a bare repo outside a hub isn't a home clone: none", async () => {
    const fs = await world({ dirs: [`${code}/api.git`, `${code}/wt`] });
    const { git } = createMockGitDiscovery([{ path: `${code}/api.git`, bare: true, worktrees: [{ path: `${code}/wt`, branch: "x" }] }]);
    expect(await resolveContext(`${code}/wt`, { fs, git })).toEqual({ stage: "none" });
    expect(await resolveContext(`${code}/api.git`, { fs, git })).toEqual({ stage: "none" });
  });
});

describe("resolveContext: inside a jade workspace (rule 2)", () => {
  const twoRepos = (): FakeRepo[] => [
    {
      path: `${code}/api`,
      worktrees: [
        { path: `${code}/login/api`, branch: "login" },
        { path: `${code}/search/api`, branch: "search" },
      ],
    },
    { path: `${code}/web`, defaultBranch: "master", worktrees: [{ path: `${code}/search/web`, branch: "search" }] },
  ];

  test("one home: parallel, with the current workspace and its siblings", async () => {
    const fs = await world({
      clones: [`${code}/api`],
      markers: { [`${code}/login`]: { api: "login" }, [`${code}/other`]: { api: "other" } },
    });
    const { git } = createMockGitDiscovery([
      {
        path: `${code}/api`,
        worktrees: [
          { path: `${code}/login/api`, branch: "login" },
          { path: `${code}/other/api`, branch: "other" },
        ],
      },
    ]);
    for (const cwd of [`${code}/login`, `${code}/login/api/src/deep`]) {
      const ctx = preHub(await resolveContext(cwd, { fs, git }));
      expect(ctx.stage).toBe("parallel");
      expect(ctx.current?.path).toBe(`${code}/login`);
      expect(ctx.currentHome).toBeNull();
      expect(ctx.workspaces.map((w) => w.name)).toEqual(["login", "other"]);
      expect(ctx.homes.map((h) => h.path)).toEqual([`${code}/api`]);
    }
  });

  test("a sibling that spans homes makes it multi, from any starting point", async () => {
    const fs = await world({
      clones: [`${code}/api`, `${code}/web`],
      markers: { [`${code}/login`]: { api: "login" }, [`${code}/search`]: { api: "search", web: "search" } },
    });
    const { git } = createMockGitDiscovery(twoRepos());

    const fromLogin = preHub(await resolveContext(`${code}/login/api`, { fs, git }));
    const fromSearch = preHub(await resolveContext(`${code}/search`, { fs, git }));
    const fromApi = preHub(await resolveContext(`${code}/api`, { fs, git }));
    const fromWeb = preHub(await resolveContext(`${code}/web`, { fs, git }));

    for (const ctx of [fromLogin, fromSearch, fromApi, fromWeb]) {
      expect(ctx.stage).toBe("multi");
      expect(ctx.homes).toEqual([
        { name: "api", path: `${code}/api`, defaultBranch: "main" },
        { name: "web", path: `${code}/web`, defaultBranch: "master" },
      ]);
      expect(ctx.workspaces.map((w) => w.path)).toEqual([`${code}/login`, `${code}/search`]);
    }
    expect(fromLogin.current?.name).toBe("login");
    expect(fromSearch.current?.apps.map((a) => [a.name, a.home])).toEqual([
      ["api", `${code}/api`],
      ["web", `${code}/web`],
    ]);
    expect(fromWeb.currentHome).toBe(`${code}/web`);
  });

  test("an app the marker lists but whose worktree is missing has no home", async () => {
    const fs = await world({ clones: [`${code}/api`], markers: { [`${code}/login`]: { api: "login", web: "login" } } });
    await fs.remove(`${code}/login/web`);
    const { git } = createMockGitDiscovery([{ path: `${code}/api`, worktrees: [{ path: `${code}/login/api`, branch: "login" }] }]);
    const ctx = preHub(await resolveContext(`${code}/login`, { fs, git }));
    expect(ctx.stage).toBe("parallel");
    expect(ctx.current?.apps).toEqual([
      { name: "api", path: `${code}/login/api`, branch: "login", home: `${code}/api` },
      { name: "web", path: `${code}/login/web`, branch: "login", home: null },
    ]);
  });

  test("an app directory inside some other repo isn't taken as the app's worktree", async () => {
    // ~ is a dotfiles repo; the workspace's api directory is a plain folder inside it.
    const fs = await world({ markers: { [`${code}/login`]: { api: "login" } } });
    const { git } = createMockGitDiscovery([{ path: V }]);
    const ctx = preHub(await resolveContext(`${code}/login`, { fs, git }));
    expect(ctx.current?.apps[0]?.home).toBeNull();
    expect(ctx.homes).toEqual([]);
  });

  test("a corrupt marker, or one of another kind, isn't a jade workspace", async () => {
    const fs = await world({
      clones: [`${code}/api`],
      dirs: [`${code}/broken/api`, `${code}/review/api`],
      files: {
        [`${code}/broken/.jade-group.json`]: "{not json",
        [`${code}/review/.jade-group.json`]: JSON.stringify({ kind: "review", branches: { api: "x" } }),
      },
    });
    const { git } = createMockGitDiscovery([
      {
        path: `${code}/api`,
        worktrees: [
          { path: `${code}/broken/api`, branch: "b" },
          { path: `${code}/review/api`, branch: "x" },
        ],
      },
    ]);
    const ctx = preHub(await resolveContext(`${code}/broken/api`, { fs, git }));
    expect(ctx.stage).toBe("solo");
    expect(ctx.unmanaged.map((u) => u.path)).toEqual([`${code}/broken/api`, `${code}/review/api`]);
  });
});

describe("resolveContext: a folder of clones (rule 4) and none (rule 5)", () => {
  test("children that are clones make a folder; bare repos, worktrees, marked and plain folders are skipped", async () => {
    const fs = await world({
      clones: [`${code}/api`, `${code}/web`],
      dirs: [`${code}/notes`, `${code}/api.git`, `${code}/hotfix`],
      markers: { [`${code}/login`]: { api: "login" } },
      files: { [`${code}/hotfix/.git`]: "gitdir: elsewhere" },
    });
    // A stray .git in the marked directory must not make the scan look inside it.
    await fs.mkdirp(`${code}/login/.git`);
    const { git, calls } = createMockGitDiscovery([
      { path: `${code}/api`, worktrees: [{ path: `${code}/login/api`, branch: "login" }, { path: `${code}/hotfix`, branch: "hotfix" }] },
      { path: `${code}/web` },
      { path: `${code}/api.git`, bare: true },
    ]);
    await fs.mkdirp(`${code}/api.git/.git`); // even with a .git, git says it's bare

    const ctx = preHub(await resolveContext(code, { fs, git }));
    expect(ctx.stage).toBe("folder");
    expect(ctx.homes.map((h) => h.name)).toEqual(["api", "web"]);
    expect(ctx.workspaces.map((w) => w.name)).toEqual(["login"]);
    expect(ctx.unmanaged.map((u) => u.path)).toEqual([`${code}/hotfix`]);
    expect(ctx.currentHome).toBeNull();
    // Plain folders and the marked workspace are never handed to git.
    const classified = calls.filter((c) => c.method === "classify").map((c) => c.path);
    expect(classified).not.toContain(`${code}/notes`);
    expect(classified).not.toContain(`${code}/login`);
  });

  test("a folder with no clones, or a missing directory, is none", async () => {
    const fs = await world({ dirs: [`${code}/notes`] });
    const { git } = createMockGitDiscovery([]);
    expect(await resolveContext(code, { fs, git })).toEqual({ stage: "none" });
    expect(await resolveContext(`${V}/nowhere`, { fs, git })).toEqual({ stage: "none" });
  });

  test("the current directory is canonicalised before comparing with git's paths", async () => {
    const fs = await world({ clones: [`${code}/api`], markers: { [`${code}/login`]: { api: "login" } } });
    const { git } = createMockGitDiscovery([{ path: `${code}/api`, worktrees: [{ path: `${code}/login/api`, branch: "login" }] }], {
      symlinks: { [`${V}/link`]: code },
    });
    const ctx = preHub(await resolveContext(`${V}/link/login`, { fs, git }));
    expect(ctx.current?.path).toBe(`${code}/login`);
    expect(ctx.workspaces).toHaveLength(1);
  });
});

describe("resolveContext against real repos", () => {
  let tempDir: Awaited<ReturnType<typeof createTempDir>>;
  afterEach(async () => {
    await tempDir?.cleanup();
  });

  test("solo → parallel → multi as workspaces appear, the same from every starting point", async () => {
    tempDir = await createTempDir();
    const root = tempDir.path;
    const codeDir = join(root, "code");
    for (const name of ["api", "web"]) {
      const upstream = await createLocalGitRepo(join(root, "upstream", name));
      await $`git branch -M main`.cwd(upstream).quiet();
      await $`git clone -q ${upstream} ${join(codeDir, name)}`.quiet();
    }
    const api = join(codeDir, "api");
    const web = join(codeDir, "web");
    await $`git checkout -q -b wip`.cwd(api).quiet(); // the home clone is on a feature branch

    expect((await resolveContext(api)).stage).toBe("solo");
    expect((await resolveContext(codeDir)).stage).toBe("folder");
    expect(await resolveContext(root)).toEqual({ stage: "none" });

    // A hand-made worktree doesn't change the stage.
    await $`git worktree add -q -b hotfix ${join(codeDir, "hotfix")}`.cwd(api).quiet();
    const solo = preHub(await resolveContext(join(codeDir, "hotfix")));
    expect(solo.stage).toBe("solo");
    expect(solo.homes).toEqual([{ name: "api", path: api, defaultBranch: "main" }]);
    expect(solo.unmanaged.map((u) => u.path)).toEqual([join(codeDir, "hotfix")]);

    // A jade workspace: parallel.
    const login = join(codeDir, "login");
    await $`git worktree add -q -b login ${join(login, "api")}`.cwd(api).quiet();
    await writeWorkspaceMeta(login, { kind: "standalone", name: "login", branches: { api: "login" } });
    const parallel = preHub(await resolveContext(join(login, "api")));
    expect(parallel.stage).toBe("parallel");
    expect(parallel.current?.apps).toEqual([{ name: "api", path: join(login, "api"), branch: "login", home: api }]);
    expect((await resolveContext(api)).stage).toBe("parallel");

    // A second workspace spanning both repos: multi, also from the first workspace.
    const search = join(codeDir, "search");
    await $`git worktree add -q -b search ${join(search, "api")}`.cwd(api).quiet();
    await $`git worktree add -q -b search ${join(search, "web")}`.cwd(web).quiet();
    await writeWorkspaceMeta(search, { kind: "standalone", name: "search", branches: { api: "search", web: "search" } });
    for (const cwd of [login, join(search, "web"), api, web]) {
      const ctx = preHub(await resolveContext(cwd));
      expect(ctx.stage).toBe("multi");
      expect(ctx.homes.map((h) => h.path)).toEqual([api, web]);
      expect(ctx.workspaces.map((w) => w.path)).toEqual([login, search]);
      expect(ctx.unmanaged.map((u) => u.path)).toEqual([join(codeDir, "hotfix")]);
    }

    // The folder skips the marked workspaces and the hand-made worktree.
    const folder = preHub(await resolveContext(codeDir));
    expect(folder.stage).toBe("folder");
    expect(folder.homes.map((h) => h.name)).toEqual(["api", "web"]);

    // Entering through a symlink gives the same answer.
    await symlink(codeDir, join(root, "link"));
    const viaLink = preHub(await resolveContext(join(root, "link", "login", "api")));
    expect(viaLink.current?.path).toBe(login);
    expect(viaLink.workspaces.map((w) => w.path)).toEqual([login, search]);
  });

  test("a hub above wins, and a workspace inside a dotfiles repo doesn't take that repo as an app's home", async () => {
    tempDir = await createTempDir();
    const root = tempDir.path;
    await mkdir(join(root, "hub", ".bare"), { recursive: true });
    await mkdir(join(root, "hub", "workspace", "x"), { recursive: true });
    expect(await resolveContext(join(root, "hub", "workspace", "x"))).toEqual({
      stage: "hub",
      hub: join(root, "hub"),
      workspace: "x",
    });

    // A repo above the workspace: its app folder is inside that repo but isn't a worktree, so it has no home.
    const home = await createLocalGitRepo(join(root, "dotfiles"));
    await mkdir(join(home, "code", "login", "api"), { recursive: true });
    await writeFile(join(home, "code", "login", ".jade-group.json"), JSON.stringify({ kind: "standalone", branches: { api: "login" } }));
    const ctx = preHub(await resolveContext(join(home, "code", "login")));
    expect(ctx.current?.apps[0]?.home).toBeNull();
  });
});
