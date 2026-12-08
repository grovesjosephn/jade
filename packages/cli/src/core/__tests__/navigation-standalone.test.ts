import { describe, test, expect, afterEach } from "bun:test";
import { join } from "path";
import { $ } from "bun";
import { resolveContext, type JadeContext, type PreHubContext } from "../context.ts";
import { createStandaloneNavigation } from "../navigation-standalone.ts";
import { resolveNavigation } from "../navigation-hub.ts";
import { resolveTarget } from "../navigation.ts";
import { writeWorkspaceMeta } from "../workspace-meta.ts";
import { createMockFileSystemBackend } from "../../test/mock-filesystem-backend.ts";
import { createMockGitDiscovery, type FakeRepo } from "../../test/mock-git-discovery.ts";
import { createLocalGitRepo, createTempDir } from "../../test/helpers.ts";

const V = "/jade-virtual-nav-standalone";
const code = `${V}/code`;

async function world(opts: { clones?: string[]; dirs?: string[]; markers?: Record<string, Record<string, string>> }) {
  const { fs } = createMockFileSystemBackend();
  for (const clone of opts.clones ?? []) await fs.mkdirp(`${clone}/.git`);
  for (const dir of opts.dirs ?? []) await fs.mkdirp(dir);
  for (const [dir, branches] of Object.entries(opts.markers ?? {})) {
    await fs.mkdirp(dir);
    await writeWorkspaceMeta(dir, { kind: "standalone", name: dir.split("/").pop(), branches }, fs);
    for (const app of Object.keys(branches)) await fs.mkdirp(`${dir}/${app}`);
  }
  return fs;
}

function preHub(ctx: JadeContext): PreHubContext {
  if (ctx.stage === "hub" || ctx.stage === "none") throw new Error(`expected a pre-hub stage, got ${ctx.stage}`);
  return ctx;
}

const parallelRepos = (): FakeRepo[] => [
  {
    path: `${code}/api`,
    branch: "wip",
    worktrees: [
      { path: `${code}/login/api`, branch: "login" },
      { path: `${code}/hotfix`, branch: "hotfix" },
    ],
  },
];

describe("standalone navigation", () => {
  test("a clone with a workspace: ^ is the clone, the workspace and the hand-made worktree are targets", async () => {
    const fs = await world({ clones: [`${code}/api`], markers: { [`${code}/login`]: { api: "login" } }, dirs: [`${code}/hotfix`] });
    const { git } = createMockGitDiscovery(parallelRepos(), { dirty: [`${code}/login/api`] });
    const ctx = preHub(await resolveContext(`${code}/api`, { fs, git }));
    const nav = createStandaloneNavigation(ctx, git);

    expect(nav.stage).toBe("parallel");
    expect(nav.scope).toBe(`${code}/api`);
    expect(await nav.listTargets()).toEqual([
      {
        name: "api",
        path: `${code}/api`,
        kind: "default",
        apps: [{ name: "api", path: `${code}/api`, branch: "wip", detached: false, dirty: false }],
      },
      {
        name: "login",
        path: `${code}/login`,
        kind: "workspace",
        apps: [{ name: "api", path: `${code}/login/api`, branch: "login", detached: false, dirty: true }],
      },
      {
        name: "api@hotfix",
        path: `${code}/hotfix`,
        kind: "unmanaged",
        apps: [{ name: "api", path: `${code}/hotfix`, branch: "hotfix", detached: false, dirty: false }],
      },
    ]);
  });

  test("the scope and the targets are the same from inside the workspace as from the clone", async () => {
    const fs = await world({ clones: [`${code}/api`], markers: { [`${code}/login`]: { api: "login" } }, dirs: [`${code}/hotfix`] });
    const { git } = createMockGitDiscovery(parallelRepos());
    const fromClone = createStandaloneNavigation(preHub(await resolveContext(`${code}/api`, { fs, git })), git);
    const fromWorkspace = createStandaloneNavigation(preHub(await resolveContext(`${code}/login/api`, { fs, git })), git);

    expect(fromWorkspace.scope).toBe(fromClone.scope);
    expect((await fromWorkspace.listTargets()).map((t) => [t.name, t.path])).toEqual(
      (await fromClone.listTargets()).map((t) => [t.name, t.path])
    );
  });

  test("a folder of clones: ^ is the folder with each clone as an app, so ^/web is one clone", async () => {
    const fs = await world({ clones: [`${code}/api`, `${code}/web`], markers: { [`${code}/search`]: { api: "search", web: "search" } } });
    const { git } = createMockGitDiscovery([
      { path: `${code}/api`, worktrees: [{ path: `${code}/search/api`, branch: "search" }] },
      { path: `${code}/web`, worktrees: [{ path: `${code}/search/web`, branch: null }] },
    ]);
    const nav = createStandaloneNavigation(preHub(await resolveContext(code, { fs, git })), git);
    expect(nav.stage).toBe("folder");
    expect(nav.scope).toBe(code);

    const targets = await nav.listTargets();
    expect(targets.map((t) => [t.name, t.kind, t.path])).toEqual([
      ["code", "default", code],
      ["search", "workspace", `${code}/search`],
    ]);
    expect(targets[0]!.apps.map((a) => a.path)).toEqual([`${code}/api`, `${code}/web`]);
    // A detached worktree shows its short hash.
    expect(targets[1]!.apps[1]).toMatchObject({ name: "web", branch: null, detached: true, head: "1111111" });

    expect(resolveTarget(targets, "^")).toMatchObject({ ok: true, path: code });
    expect(resolveTarget(targets, "^/web")).toMatchObject({ ok: true, path: `${code}/web` });
    expect(resolveTarget(targets, "search/api")).toMatchObject({ ok: true, path: `${code}/search/api` });
  });

  test("an app whose worktree is gone is left out of its workspace", async () => {
    const fs = await world({ clones: [`${code}/api`, `${code}/web`], markers: { [`${code}/x`]: { api: "x", web: "x" } } });
    const { git } = createMockGitDiscovery([
      { path: `${code}/api`, worktrees: [{ path: `${code}/x/api`, branch: "x" }] },
      { path: `${code}/web` },
    ]);
    const nav = createStandaloneNavigation(preHub(await resolveContext(`${code}/api`, { fs, git })), git);
    const x = (await nav.listTargets()).find((t) => t.name === "x");
    expect(x?.apps.map((a) => a.name)).toEqual(["api"]);
  });
});

describe("resolveNavigation picks the stage", () => {
  test("with no hub, a clone gets the pre-hub provider", async () => {
    const fs = await world({ clones: [`${code}/api`] });
    const { git } = createMockGitDiscovery([{ path: `${code}/api` }]);
    const nav = await resolveNavigation({}, { fs, discovery: git, cwd: `${code}/api` });
    expect(nav?.stage).toBe("solo");
    expect((await nav!.listTargets()).map((t) => t.name)).toEqual(["api"]);
  });

  test("an explicit --hub never runs discovery", async () => {
    const fs = await world({ clones: [`${code}/api`], dirs: [`${V}/hub/.bare`] });
    const { git, calls } = createMockGitDiscovery([{ path: `${code}/api` }]);
    const nav = await resolveNavigation({ hub: `${V}/hub` }, { fs, discovery: git, cwd: `${code}/api` });
    expect(nav?.stage).toBe("hub");
    expect(nav?.scope).toBe(`${V}/hub`);
    expect(calls).toEqual([]);
  });

  test("nowhere jade can use is null", async () => {
    const fs = await world({ dirs: [`${V}/empty`] });
    const { git } = createMockGitDiscovery([]);
    expect(await resolveNavigation({}, { fs, discovery: git, cwd: `${V}/empty` })).toBeNull();
  });
});

describe("standalone navigation against a real repo", () => {
  let tempDir: Awaited<ReturnType<typeof createTempDir>>;
  afterEach(async () => {
    await tempDir?.cleanup();
  });

  test("lists the clone, a jade workspace and a hand-made worktree, with real branches and dirt", async () => {
    tempDir = await createTempDir();
    const api = await createLocalGitRepo(join(tempDir.path, "code", "api"));
    await $`git branch -M main`.cwd(api).quiet();
    const login = join(tempDir.path, "code", "login");
    await $`git worktree add -q -b login ${join(login, "api")}`.cwd(api).quiet();
    await writeWorkspaceMeta(login, { kind: "standalone", name: "login", branches: { api: "login" } });
    await $`git worktree add -q -b hotfix ${join(tempDir.path, "code", "hotfix")}`.cwd(api).quiet();
    await Bun.write(join(login, "api", "new.txt"), "x\n");

    const nav = await resolveNavigation({}, { cwd: join(login, "api") });
    expect(nav?.stage).toBe("parallel");
    expect(nav?.scope).toBe(api);
    const targets = await nav!.listTargets();
    expect(targets.map((t) => [t.name, t.kind, t.apps[0]?.branch, t.apps[0]?.dirty])).toEqual([
      ["api", "default", "main", false],
      ["login", "workspace", "login", true],
      ["api@hotfix", "unmanaged", "hotfix", false],
    ]);
  });
});
