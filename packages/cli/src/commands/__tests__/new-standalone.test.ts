import { describe, test, expect, afterEach } from "bun:test";
import { existsSync, readFileSync } from "fs";
import { mkdir, writeFile } from "fs/promises";
import { join } from "path";
import { $ } from "bun";
import { makeWorkspaceNewCommand, type SelectAppsFn } from "../workspace/new.ts";
import { createLocalGitRepo, createTempDir, expectsExit, type TempDir } from "../../test/helpers.ts";
import { createMockFileSystemBackend } from "../../test/mock-filesystem-backend.ts";
import { createMockGitDiscovery } from "../../test/mock-git-discovery.ts";
import { createMockGitBackend } from "../../test/mock-git-backend.ts";
import { createHubFixture, type HubFixture } from "../../test/hub-fixture.ts";
import { readStandaloneMeta } from "../../core/workspace-meta.ts";
import { chooseHomes, planStandaloneWorkspace } from "../../core/workspace-standalone.ts";
import { resolveContext, type PreHubContext } from "../../core/context.ts";
import { realFileSystemBackend } from "../../adapters/fs-backend.ts";

const git = (cwd: string) => ({
  out: async (...args: string[]) => (await $`git ${args}`.cwd(cwd).quiet()).stdout.toString().trim(),
});

/** A normal clone of a local upstream, on `main`, with one commit */
async function clone(root: string, name: string): Promise<string> {
  const upstream = await createLocalGitRepo(join(root, "upstream", name));
  await $`git branch -M main`.cwd(upstream).quiet();
  const path = join(root, "code", name);
  await $`git clone -q ${upstream} ${path}`.quiet();
  await $`git config user.email t@t && git config user.name T`.cwd(path).quiet();
  return path;
}

describe("standalone jade new", () => {
  let tmp: TempDir;
  afterEach(async () => {
    await tmp?.cleanup();
  });

  function newCmd(cwd: string, opts: { selectApps?: SelectAppsFn } = {}) {
    const cds: string[] = [];
    const cmd = makeWorkspaceNewCommand(undefined, opts.selectApps, undefined, { cwd, requestCd: (p) => cds.push(p) });
    return { run: (args: Record<string, unknown>) => cmd.run!({ args: { all: false, ...args } } as any), cds };
  }

  test("a fresh git init (no commits) is refused with the reason and the fix, with or without --from", async () => {
    tmp = await createTempDir();
    const jay = join(tmp.path, "code", "jay");
    await mkdir(jay, { recursive: true });
    await $`git init -q -b main`.cwd(jay).quiet();

    const context = (await resolveContext(jay)) as PreHubContext;
    expect(context.homes[0]).toMatchObject({ name: "jay", defaultBranch: null, empty: true });
    for (const from of [undefined, "main"]) {
      const plan = await planStandaloneWorkspace("login", context.homes, { from }, realFileSystemBackend);
      expect(plan.ok).toBe(false);
      if (plan.ok) continue;
      expect(plan.diagnostic?.code).toBe("JADE_E001");
      expect(plan.reason).toContain("jay has no commits yet");
      expect(plan.reason).toContain(`git -C ${context.homes[0]!.path} commit --allow-empty`);
      expect(plan.reason).not.toContain("--from");
    }

    await expectsExit(() => newCmd(jay).run({ name: "login" }));
    await expectsExit(() => newCmd(jay).run({ name: "login", from: "main" }));
    expect(existsSync(join(tmp.path, "code", "login"))).toBe(false);
  });

  test("in a clone: a sibling workspace on a new branch from the default branch, and the clone is untouched", async () => {
    tmp = await createTempDir();
    const api = await clone(tmp.path, "api");
    // The home is on a feature branch, with a commit main doesn't have and uncommitted work.
    await $`git checkout -q -b wip`.cwd(api).quiet();
    await writeFile(join(api, "wip.txt"), "wip\n");
    await $`git add wip.txt && git commit -q -m wip`.cwd(api).quiet();
    await writeFile(join(api, "README.md"), "edited\n");
    await writeFile(join(api, "untracked.txt"), "u\n");

    const { run, cds } = newCmd(api);
    await run({ name: "feat" });

    const wt = join(tmp.path, "code", "feat", "api");
    expect(await git(wt).out("rev-parse", "--abbrev-ref", "HEAD")).toBe("feat");
    // Started from main, not from the home's wip branch.
    expect(await git(wt).out("rev-parse", "HEAD")).toBe(await git(api).out("rev-parse", "origin/main"));
    expect(existsSync(join(wt, "wip.txt"))).toBe(false);
    // The home keeps its branch and its uncommitted work.
    expect(await git(api).out("rev-parse", "--abbrev-ref", "HEAD")).toBe("wip");
    expect(readFileSync(join(api, "README.md"), "utf8")).toBe("edited\n");
    expect(existsSync(join(api, "untracked.txt"))).toBe(true);

    expect(await readStandaloneMeta(join(tmp.path, "code", "feat"))).toEqual({
      kind: "standalone",
      name: "feat",
      branches: { api: "feat" },
    });
    expect(cds).toEqual([join(tmp.path, "code", "feat")]);
  });

  test("copies the home's .env when the new worktree has none", async () => {
    tmp = await createTempDir();
    const api = await clone(tmp.path, "api");
    await writeFile(join(api, ".gitignore"), ".env\n");
    await $`git add .gitignore && git commit -q -m ignore`.cwd(api).quiet();
    await writeFile(join(api, ".env"), "SECRET=1\n");

    await newCmd(api).run({ name: "feat", from: "HEAD" });
    expect(readFileSync(join(tmp.path, "code", "feat", "api", ".env"), "utf8")).toBe("SECRET=1\n");
  });

  test("a second workspace from inside the first: same home, and the stage becomes parallel", async () => {
    tmp = await createTempDir();
    const api = await clone(tmp.path, "api");
    await newCmd(api).run({ name: "one" });
    const { run, cds } = newCmd(join(tmp.path, "code", "one", "api"));
    await run({ name: "two" });
    expect(await git(join(tmp.path, "code", "two", "api")).out("rev-parse", "--abbrev-ref", "HEAD")).toBe("two");
    expect(cds).toEqual([join(tmp.path, "code", "two")]);
  });

  test("the branch checked out in the home clone is refused, and the directory is removed again", async () => {
    tmp = await createTempDir();
    const api = await clone(tmp.path, "api");
    await $`git checkout -q -b login`.cwd(api).quiet();

    const { run, cds } = newCmd(api);
    await expectsExit(() => run({ name: "login" }));
    expect(existsSync(join(tmp.path, "code", "login"))).toBe(false);
    expect(await git(api).out("branch", "--list", "login-*")).toBe("");
    expect(cds).toEqual([]);
  });

  test("a directory that isn't a jade workspace is refused before anything is made", async () => {
    tmp = await createTempDir();
    const api = await clone(tmp.path, "api");
    await mkdir(join(tmp.path, "code", "notes"));
    await expectsExit(() => newCmd(api).run({ name: "notes" }));
    expect(await git(api).out("branch", "--list", "notes")).toBe("");
  });

  test("a folder of clones: --apps picks the repos, and without it nothing is made", async () => {
    tmp = await createTempDir();
    const a = await clone(tmp.path, "a");
    const b = await clone(tmp.path, "b");
    await clone(tmp.path, "c");
    const folder = join(tmp.path, "code");

    // No --apps, no -a, and the picker gets nothing: refused, never every repo.
    await expectsExit(() => newCmd(folder, { selectApps: async () => [] }).run({ name: "x" }));
    expect(existsSync(join(folder, "x"))).toBe(false);

    const { run, cds } = newCmd(folder);
    await run({ name: "x", apps: "a,b" });
    for (const home of [a, b]) {
      const wt = join(folder, "x", home.split("/").pop()!);
      expect(await git(wt).out("rev-parse", "--abbrev-ref", "HEAD")).toBe("x");
    }
    expect(existsSync(join(folder, "x", "c"))).toBe(false);
    expect((await readStandaloneMeta(join(folder, "x")))?.branches).toEqual({ a: "x", b: "x" });
    expect(cds).toEqual([join(folder, "x")]);
  });

  test("the picker's choice is used in a folder, and new from inside a multi-repo workspace takes its repos", async () => {
    tmp = await createTempDir();
    await clone(tmp.path, "a");
    await clone(tmp.path, "b");
    await clone(tmp.path, "c");
    const folder = join(tmp.path, "code");
    let offered: string[] = [];
    await newCmd(folder, { selectApps: async (apps) => ((offered = apps), ["b", "c"]) }).run({ name: "x" });
    expect(offered).toEqual(["a", "b", "c"]);

    await newCmd(join(folder, "x", "b")).run({ name: "y" });
    expect((await readStandaloneMeta(join(folder, "y")))?.branches).toEqual({ b: "y", c: "y" });
  });

  test("an existing workspace gets the missing repos added, and its marker keeps the others", async () => {
    tmp = await createTempDir();
    await clone(tmp.path, "a");
    await clone(tmp.path, "b");
    const folder = join(tmp.path, "code");
    await newCmd(folder).run({ name: "x", apps: "a" });
    await newCmd(folder).run({ name: "x", apps: "a,b" });
    expect((await readStandaloneMeta(join(folder, "x")))?.branches).toEqual({ a: "x", b: "x" });
    // Everything already there is an error.
    await expectsExit(() => newCmd(folder).run({ name: "x", apps: "a,b" }));
  });

  test("unknown repos in --apps are refused", async () => {
    tmp = await createTempDir();
    await clone(tmp.path, "a");
    await expectsExit(() => newCmd(join(tmp.path, "code")).run({ name: "x", apps: "a,zzz" }));
    expect(existsSync(join(tmp.path, "code", "x"))).toBe(false);
  });
});

describe("standalone jade new without git", () => {
  const V = "/jade-virtual-new-standalone";

  test("a home with no findable default branch is refused clearly, before anything is made", async () => {
    const { fs } = createMockFileSystemBackend();
    await fs.mkdirp(`${V}/code/api/.git`);
    const { git: discovery } = createMockGitDiscovery([{ path: `${V}/code/api`, defaultBranch: null }]);
    const mock = createMockGitBackend();
    let message = "";
    const origError = console.error;
    console.error = (...a: unknown[]) => void (message += a.join(" "));
    try {
      const cmd = makeWorkspaceNewCommand(mock.git, undefined, fs, { discovery, cwd: `${V}/code/api`, requestCd: () => {} });
      await expectsExit(() => cmd.run!({ args: { name: "feat", all: false } } as any));
    } finally {
      console.error = origError;
    }
    expect(message).toContain("default branch");
    expect(message).toContain("--from");
    expect(await fs.pathExists(`${V}/code/feat`)).toBe(false);
    expect(mock.calls.some((c) => c.method === "worktreeAdd")).toBe(false);
  });

  test("nowhere jade can work is an error", async () => {
    const { fs } = createMockFileSystemBackend();
    await fs.mkdirp(`${V}/empty`);
    const { git: discovery } = createMockGitDiscovery([]);
    const cmd = makeWorkspaceNewCommand(createMockGitBackend().git, undefined, fs, { discovery, cwd: `${V}/empty` });
    await expectsExit(() => cmd.run!({ args: { name: "feat", all: false } } as any));
  });

  test("chooseHomes: the clone in solo, the workspace's homes inside one, otherwise ask", () => {
    const home = (name: string) => ({ name, path: `${V}/code/${name}`, defaultBranch: "main" });
    const base: PreHubContext = {
      stage: "solo",
      homes: [home("api")],
      currentHome: `${V}/code/api`,
      current: null,
      workspaces: [],
      unmanaged: [],
    };
    expect(chooseHomes(base, {})).toEqual({ kind: "chosen", homes: [home("api")] });

    const folder: PreHubContext = { ...base, stage: "folder", homes: [home("a"), home("b")], currentHome: null };
    expect(chooseHomes(folder, {})).toEqual({ kind: "ask", homes: [home("a"), home("b")] });
    expect(chooseHomes(folder, { all: true })).toEqual({ kind: "chosen", homes: [home("a"), home("b")] });
    expect(chooseHomes(folder, { apps: "b" })).toEqual({ kind: "chosen", homes: [home("b")] });
    expect(chooseHomes(folder, { apps: "b,q" }).kind).toBe("error");

    const inside: PreHubContext = {
      ...folder,
      stage: "multi",
      current: {
        name: "x",
        path: `${V}/code/x`,
        apps: [{ name: "b", path: `${V}/code/x/b`, branch: "x", home: `${V}/code/b` }],
      },
    };
    expect(chooseHomes(inside, {})).toEqual({ kind: "chosen", homes: [home("b")] });

    // A clone among multi-repo workspaces asks rather than guessing.
    expect(chooseHomes({ ...folder, stage: "multi", currentHome: `${V}/code/a` }, {}).kind).toBe("ask");
  });

  test("planStandaloneWorkspace: --from stands in for a missing default branch; a clone's own name is refused", async () => {
    const { fs } = createMockFileSystemBackend();
    const noDefault = { name: "api", path: `${V}/code/api`, defaultBranch: null };
    const plan = await planStandaloneWorkspace("feat", [noDefault], { from: "develop" }, fs);
    expect(plan).toMatchObject({ ok: true, path: `${V}/code/feat`, existing: false, apps: [{ name: "api", startPoint: "develop" }] });
    expect((await planStandaloneWorkspace("api", [noDefault], { from: "x" }, fs)).ok).toBe(false);
  });
});

describe("hub jade new", () => {
  let fx: HubFixture | undefined;
  afterEach(async () => {
    await fx?.tempDir.cleanup();
    fx = undefined;
  });

  test("asks the shell to cd into the new workspace", async () => {
    fx = await createHubFixture(["api"]);
    const cds: string[] = [];
    await makeWorkspaceNewCommand(fx.mock.git, undefined, undefined, { requestCd: (p) => cds.push(p) }).run!({
      args: { name: "feat", all: true, hub: fx.root },
    } as any);
    expect(cds).toEqual([join(fx.root, "workspace", "feat")]);
  });
});
