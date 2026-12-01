import { describe, test, expect, afterEach } from "bun:test";
import { existsSync, readFileSync } from "fs";
import { mkdir, writeFile } from "fs/promises";
import { join } from "path";
import { $ } from "bun";
import { makeAddCommand } from "../add.ts";
import { makeWorkspaceAddCommand } from "../workspace/add.ts";
import { makeWorkspaceNewCommand } from "../workspace/new.ts";
import { createLocalGitRepo, createTempDir, expectsExit, type TempDir } from "../../test/helpers.ts";
import { readStandaloneMeta } from "../../core/workspace-meta.ts";
import { resolveContext } from "../../core/context.ts";
import { realFileSystemBackend } from "../../adapters/fs-backend.ts";

const out = async (cwd: string, ...args: string[]) => (await $`git ${args}`.cwd(cwd).quiet()).stdout.toString().trim();

/** An upstream repo on `main` with one commit, `.env` ignored */
async function upstream(root: string, name: string): Promise<string> {
  const path = await createLocalGitRepo(join(root, "upstream", name));
  await $`git branch -M main`.cwd(path).quiet();
  await writeFile(join(path, ".gitignore"), ".env\n");
  await $`git add .gitignore && git commit -q -m ignore`.cwd(path).quiet();
  return path;
}

async function clone(root: string, name: string): Promise<string> {
  const up = await upstream(root, name);
  const path = join(root, "code", name);
  await $`git clone -q ${up} ${path}`.quiet();
  await $`git config user.email t@t && git config user.name T`.cwd(path).quiet();
  return path;
}

/** ~/code/api, and a jade workspace ~/code/login made from it */
async function workspace(root: string): Promise<{ api: string; login: string }> {
  const api = await clone(root, "api");
  const cmd = makeWorkspaceNewCommand(undefined, undefined, undefined, { cwd: api, requestCd: () => {} });
  await cmd.run!({ args: { name: "login", all: false } } as any);
  return { api, login: join(root, "code", "login") };
}

const add = (cwd: string, args: Record<string, unknown>) =>
  makeAddCommand(undefined, undefined, undefined, undefined, { cwd }).run!({ args: { new: false, remote: false, public: false, ...args } } as any);

describe("jade add before a hub", () => {
  let tmp: TempDir;
  afterEach(async () => {
    await tmp?.cleanup();
  });

  test("by name: a sibling clone joins the workspace on its branch, and the stage becomes multi", async () => {
    tmp = await createTempDir();
    const { login } = await workspace(tmp.path);
    const web = await clone(tmp.path, "web");
    await writeFile(join(web, ".env"), "WEB=1\n");
    await writeFile(join(web, "README.md"), "uncommitted in the clone\n");

    await add(join(login, "api"), { repoNameOrUrl: "web" });

    const wt = join(login, "web");
    expect(await out(wt, "rev-parse", "--abbrev-ref", "HEAD")).toBe("login");
    expect(await out(wt, "rev-parse", "HEAD")).toBe(await out(web, "rev-parse", "origin/main"));
    expect(readFileSync(join(wt, ".env"), "utf8")).toBe("WEB=1\n");
    // The sibling clone is untouched.
    expect(await out(web, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
    expect(readFileSync(join(web, "README.md"), "utf8")).toBe("uncommitted in the clone\n");

    expect(await readStandaloneMeta(login, realFileSystemBackend)).toMatchObject({
      kind: "standalone",
      branches: { api: "login", web: "login" },
    });
    expect((await resolveContext(login)).stage).toBe("multi");
  });

  test("by path, from a subdirectory", async () => {
    tmp = await createTempDir();
    const { login } = await workspace(tmp.path);
    await clone(tmp.path, "web");
    await mkdir(join(login, "api", "src"));
    await add(join(login, "api", "src"), { repoNameOrUrl: "../../../web" });
    expect(await out(join(login, "web"), "rev-parse", "--abbrev-ref", "HEAD")).toBe("login");
  });

  test("by URL: clones beside the others first, with --name choosing the folder", async () => {
    tmp = await createTempDir();
    const { login } = await workspace(tmp.path);
    const up = await upstream(tmp.path, "web-service");

    await add(login, { repoNameOrUrl: `file://${up}` });
    expect(await out(join(tmp.path, "code", "web-service"), "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
    expect(await out(join(login, "web-service"), "rev-parse", "--abbrev-ref", "HEAD")).toBe("login");

    const up2 = await upstream(tmp.path, "lib");
    await add(login, { repoNameOrUrl: `file://${up2}`, name: "shared" });
    expect(existsSync(join(tmp.path, "code", "shared", ".git"))).toBe(true);
    expect(existsSync(join(login, "shared"))).toBe(true);
  });

  test("an existing branch of the workspace's name is checked out as it is", async () => {
    tmp = await createTempDir();
    const { login } = await workspace(tmp.path);
    const web = await clone(tmp.path, "web");
    await $`git branch login`.cwd(web).quiet();
    await $`git checkout -q login && git commit -q --allow-empty -m on-login && git checkout -q main`.cwd(web).quiet();
    await add(login, { repoNameOrUrl: "web" });
    expect(await out(join(login, "web"), "rev-parse", "HEAD")).toBe(await out(web, "rev-parse", "login"));
  });

  test("refuses, writing nothing", async () => {
    tmp = await createTempDir();
    const { api, login } = await workspace(tmp.path);
    const web = await clone(tmp.path, "web");
    await mkdir(join(tmp.path, "code", "notes"));
    const before = await readStandaloneMeta(login, realFileSystemBackend);

    // No such clone; a folder that isn't a clone; the URL's folder is taken; already present.
    await expectsExit(() => add(login, { repoNameOrUrl: "nope" }));
    await expectsExit(() => add(login, { repoNameOrUrl: "notes" }));
    await expectsExit(() => add(login, { repoNameOrUrl: `file://${join(tmp.path, "upstream", "web")}` }));
    await expectsExit(() => add(login, { repoNameOrUrl: "api" }));
    // Another workspace isn't a clone.
    await expectsExit(() => add(login, { repoNameOrUrl: "login" }));
    // Hub-only flags.
    await expectsExit(() => add(login, { repoNameOrUrl: "web", new: true }));
    await expectsExit(() => add(login, { repoNameOrUrl: "web", branch: "dev" }));
    await expectsExit(() => add(login, { repoNameOrUrl: "web", name: "x" }));
    // Not inside a workspace: in the clone, and in the folder of clones.
    await expectsExit(() => add(api, { repoNameOrUrl: "web" }));
    await expectsExit(() => add(join(tmp.path, "code"), { repoNameOrUrl: "web" }));

    expect(await readStandaloneMeta(login, realFileSystemBackend)).toEqual(before);
    expect(existsSync(join(login, "web"))).toBe(false);
    expect(await out(web, "branch", "--list", "login")).toBe("");
  });

  test("the workspace's branch checked out in the sibling clone is refused, not renamed", async () => {
    tmp = await createTempDir();
    const { login } = await workspace(tmp.path);
    const web = await clone(tmp.path, "web");
    await $`git checkout -q -b login`.cwd(web).quiet();
    await expectsExit(() => add(login, { repoNameOrUrl: "web" }));
    expect(existsSync(join(login, "web"))).toBe(false);
    expect((await readStandaloneMeta(login, realFileSystemBackend))?.branches).toEqual({ api: "login" });
  });

  test("jade workspace add --repo takes a sibling clone's name, not a URL", async () => {
    tmp = await createTempDir();
    const { login } = await workspace(tmp.path);
    await clone(tmp.path, "web");
    const cmd = makeWorkspaceAddCommand({ run: () => {} }, undefined, undefined, { cwd: login });
    const run = (repo: string) => cmd.run!({ args: { repo, all: false } } as any);

    await expectsExit(() => run(`file://${join(tmp.path, "upstream", "web")}`));
    await run("web");
    expect(await out(join(login, "web"), "rev-parse", "--abbrev-ref", "HEAD")).toBe("login");
  });
});
