import { describe, test, expect, afterEach } from "bun:test";
import { existsSync } from "fs";
import { mkdir, writeFile, rm } from "fs/promises";
import { join } from "path";
import { $ } from "bun";
import { makeWorkspaceNewCommand } from "../workspace/new.ts";
import { makeWorkspaceRemoveCommand } from "../workspace/remove.ts";
import { createLocalGitRepo, createTempDir, expectsExit, type TempDir } from "../../test/helpers.ts";
import { readStandaloneMeta, writeWorkspaceMeta } from "../../core/workspace-meta.ts";

async function branches(repo: string): Promise<string[]> {
  const format = "--format=%(refname:short)";
  const out = (await $`git for-each-ref ${format} refs/heads`.cwd(repo).quiet()).stdout.toString();
  return out.split("\n").filter(Boolean).sort();
}

describe("standalone jade workspace remove", () => {
  let tmp: TempDir;
  afterEach(async () => {
    await tmp?.cleanup();
  });

  /** Clones under <tmp>/code, and a workspace `name` made from them by `jade new` */
  async function setup(repos: string[], name = "feat") {
    tmp = await createTempDir();
    const code = join(tmp.path, "code");
    for (const repo of repos) {
      const path = await createLocalGitRepo(join(code, repo));
      await $`git branch -M main`.cwd(path).quiet();
    }
    const cwd = repos.length === 1 ? join(code, repos[0]!) : code;
    await makeWorkspaceNewCommand(undefined, undefined, undefined, { cwd, requestCd: () => {} }).run!({
      args: { name, all: repos.length > 1 },
    } as any);
    const workspace = join(code, name);
    const remove = (args: Record<string, unknown> = {}, from = cwd) =>
      makeWorkspaceRemoveCommand(undefined, undefined, undefined, from).run!({ args: { name, ...args } } as any);
    return { code, workspace, remove, home: (repo: string) => join(code, repo), app: (repo: string) => join(workspace, repo) };
  }

  test("removes the worktree, the marker and the empty directory; the branch stays in the clone", async () => {
    const { workspace, remove, home } = await setup(["api"]);
    await remove();
    expect(existsSync(workspace)).toBe(false);
    expect(await branches(home("api"))).toEqual(["feat", "main"]);
    expect((await $`git worktree list --porcelain`.cwd(home("api")).quiet()).stdout.toString()).not.toContain(workspace);
  });

  test("works from inside the workspace being removed", async () => {
    const { workspace, remove, app } = await setup(["api"]);
    await remove({}, app("api"));
    expect(existsSync(workspace)).toBe(false);
  });

  test("uncommitted work is refused before anything is touched, and --force removes it", async () => {
    const { workspace, remove, app } = await setup(["a", "b"]);
    await writeFile(join(app("b"), "wip.txt"), "wip\n");

    await expectsExit(() => remove());
    expect(existsSync(app("a"))).toBe(true);
    expect(existsSync(join(app("b"), "wip.txt"))).toBe(true);
    expect(await readStandaloneMeta(workspace)).not.toBeNull();

    await remove({ force: true });
    expect(existsSync(workspace)).toBe(false);
  });

  test("stops at the first worktree git won't remove, keeping the rest and the marker", async () => {
    const { workspace, remove, app, home } = await setup(["a", "b"]);
    await $`git worktree lock ${app("b")}`.cwd(home("b")).quiet();

    await expectsExit(() => remove());
    expect(existsSync(app("a"))).toBe(false);
    expect(existsSync(app("b"))).toBe(true);
    expect(await readStandaloneMeta(workspace)).not.toBeNull();
    await $`git worktree unlock ${app("b")}`.cwd(home("b")).quiet();
  });

  test("--delete-branches deletes each app's branch in its home clone", async () => {
    const { remove, home } = await setup(["a", "b"]);
    await remove({ deleteBranches: true });
    expect(await branches(home("a"))).toEqual(["main"]);
    expect(await branches(home("b"))).toEqual(["main"]);
  });

  test("--delete-branches never deletes a clone's default branch", async () => {
    tmp = await createTempDir();
    const api = await createLocalGitRepo(join(tmp.path, "code", "api"));
    await $`git branch -M main`.cwd(api).quiet();
    await $`git checkout -q -b wip`.cwd(api).quiet();
    // `jade new main` checks out the existing main rather than making a branch.
    await makeWorkspaceNewCommand(undefined, undefined, undefined, { cwd: api, requestCd: () => {} }).run!({
      args: { name: "main", all: false },
    } as any);
    expect((await readStandaloneMeta(join(tmp.path, "code", "main")))?.branches).toEqual({ api: "main" });
    await makeWorkspaceRemoveCommand(undefined, undefined, undefined, api).run!({
      args: { name: "main", deleteBranches: true, force: true },
    } as any);
    expect(existsSync(join(tmp.path, "code", "main"))).toBe(false);
    expect(await branches(api)).toEqual(["main", "wip"]);
  });

  test("files of the user's keep the directory; .DS_Store doesn't", async () => {
    const { workspace, remove } = await setup(["api"]);
    await writeFile(join(workspace, ".DS_Store"), "x");
    await writeFile(join(workspace, "notes.txt"), "mine\n");
    await remove();
    expect(existsSync(join(workspace, "notes.txt"))).toBe(true);
    expect(existsSync(join(workspace, ".DS_Store"))).toBe(false);
    expect(await readStandaloneMeta(workspace)).toBeNull();
  });

  test("a directory without jade's marker is refused, and nothing in it is touched", async () => {
    const { code, home } = await setup(["api"]);
    await mkdir(join(code, "notes"));
    await writeFile(join(code, "notes", "a.txt"), "x\n");
    await expectsExit(() =>
      makeWorkspaceRemoveCommand(undefined, undefined, undefined, home("api")).run!({ args: { name: "notes", force: true } } as any)
    );
    expect(existsSync(join(code, "notes", "a.txt"))).toBe(true);
    // An unknown name and a path-like one are errors too.
    for (const name of ["nope", "..", "/tmp"]) {
      await expectsExit(() =>
        makeWorkspaceRemoveCommand(undefined, undefined, undefined, home("api")).run!({ args: { name, force: true } } as any)
      );
    }
  });

  test("a marker whose worktrees are already gone is cleaned up", async () => {
    const { workspace, remove, home, app } = await setup(["api"]);
    await rm(app("api"), { recursive: true, force: true });
    await $`git worktree prune`.cwd(home("api")).quiet();
    await remove();
    expect(existsSync(workspace)).toBe(false);
  });

  test("an app folder that isn't a worktree is refused rather than deleted", async () => {
    tmp = await createTempDir();
    const code = join(tmp.path, "code");
    const api = await createLocalGitRepo(join(code, "api"));
    const workspace = join(code, "feat");
    await mkdir(join(workspace, "api"), { recursive: true });
    await writeFile(join(workspace, "api", "precious.txt"), "x\n");
    await writeWorkspaceMeta(workspace, { kind: "standalone", name: "feat", branches: { api: "feat" } });

    await expectsExit(() =>
      makeWorkspaceRemoveCommand(undefined, undefined, undefined, api).run!({ args: { name: "feat", force: true } } as any)
    );
    expect(existsSync(join(workspace, "api", "precious.txt"))).toBe(true);
  });
});
