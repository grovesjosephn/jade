import { describe, test, expect, afterEach } from "bun:test";
import { writeFile, mkdir } from "fs/promises";
import { existsSync } from "fs";
import { join } from "path";
import { $ } from "bun";
import { realMoveWorkBackend as mover } from "../git-move-work.ts";
import { createLocalGitRepo, createTempDir, type TempDir } from "../../test/helpers.ts";

describe("git-move-work", () => {
  let tmp: TempDir;
  afterEach(async () => {
    await tmp?.cleanup();
  });

  test("inspect reports branch, detached HEAD, dirtiness and an operation in progress", async () => {
    tmp = await createTempDir();
    const repo = await createLocalGitRepo(join(tmp.path, "r"));
    await $`git branch -M main`.cwd(repo).quiet();
    let state = await mover.inspect(repo);
    expect(state).toMatchObject({ branch: "main", operation: null, dirty: false });

    await writeFile(join(repo, "u.txt"), "u\n");
    expect((await mover.inspect(repo)).dirty).toBe(true);

    await $`git checkout -q --detach`.cwd(repo).quiet();
    state = await mover.inspect(repo);
    expect(state.branch).toBeNull();

    // A merge in progress, in a linked worktree (its own git dir).
    await $`git checkout -q main && git add u.txt && git commit -q -m u`.cwd(repo).quiet();
    await $`git worktree add -q -b side ${join(tmp.path, "side")} HEAD~1`.cwd(repo).quiet();
    const side = join(tmp.path, "side");
    await writeFile(join(side, "u.txt"), "other\n");
    await $`git add u.txt && git commit -q -m other`.cwd(side).quiet();
    await $`git merge main`.cwd(side).quiet().nothrow();
    expect((await mover.inspect(side)).operation).toBe("a merge");
    expect((await mover.inspect(repo)).operation).toBeNull();
  });

  test("stashAll leaves nested repos behind", async () => {
    tmp = await createTempDir();
    const repo = await createLocalGitRepo(join(tmp.path, "r"));
    await mkdir(join(repo, "nested"));
    await $`git init -q`.cwd(join(repo, "nested")).quiet();
    await writeFile(join(repo, "nested", "n"), "n\n");

    await writeFile(join(repo, "README.md"), "changed\n");
    const stash = await mover.stashAll(repo, "with a change");
    expect(stash).not.toBeNull();
    expect(await mover.leftovers(repo)).toEqual(["nested/"]);
    expect(existsSync(join(repo, "nested", "n"))).toBe(true);
    expect(await mover.dropStash(repo, stash!)).toBe(true);
    expect(await mover.dropStash(repo, stash!)).toBe(false);
  });
});
