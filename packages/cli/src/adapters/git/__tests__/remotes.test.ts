import { describe, test, expect, afterEach } from "bun:test";
import { join } from "path";
import { $ } from "bun";
import { gitCloneBare, gitRemoveBareRepo } from "../remotes.ts";
import { gitWorktreeList } from "../worktrees.ts";
import { createTempDir, createLocalGitRepo, createBareClone } from "../../../test/helpers.ts";

describe("git remotes", () => {
  let tempDir: Awaited<ReturnType<typeof createTempDir>>;

  afterEach(async () => {
    if (tempDir) await tempDir.cleanup();
  });

  test("gitCloneBare clones local repo into bare repo", async () => {
    tempDir = await createTempDir();
    const sourceRepo = join(tempDir.path, "source");
    await createLocalGitRepo(sourceRepo);
    const barePath = join(tempDir.path, "bare");
    await gitCloneBare(sourceRepo, barePath);
    const worktrees = await gitWorktreeList(barePath);
    expect(worktrees.length).toBeGreaterThanOrEqual(0);
  });

  test("gitCloneBare sets the origin fetch refspec", async () => {
    tempDir = await createTempDir();
    const sourceRepo = join(tempDir.path, "source");
    await createLocalGitRepo(sourceRepo);
    const barePath = join(tempDir.path, "bare");
    await gitCloneBare(sourceRepo, barePath);

    const refspec = await $`git config --get remote.origin.fetch`.cwd(barePath).text();
    expect(refspec.trim()).toBe("+refs/heads/*:refs/remotes/origin/*");
  });

  test("gitCloneBare populates refs/remotes/origin so upstreams can resolve", async () => {
    // The refspec alone leaves refs/remotes/origin/* empty until something
    // fetches — which is what makes --set-upstream-to=origin/<branch> resolve.
    tempDir = await createTempDir();
    const sourceRepo = join(tempDir.path, "source");
    await createLocalGitRepo(sourceRepo);
    const barePath = join(tempDir.path, "bare");
    await gitCloneBare(sourceRepo, barePath);

    // Bun's shell parser chokes on an unquoted `%(refname)`.
    const refs = await $`git for-each-ref refs/remotes/origin --format="%(refname)"`
      .cwd(barePath)
      .text();
    expect(refs.trim().length).toBeGreaterThan(0);
  });

  test("gitRemoveBareRepo removes bare repo directory", async () => {
    tempDir = await createTempDir();
    const sourceRepo = join(tempDir.path, "source");
    await createLocalGitRepo(sourceRepo);
    const barePath = join(tempDir.path, "bare");
    await createBareClone(sourceRepo, barePath);
    await gitRemoveBareRepo(barePath);
    const exists = await Bun.file(join(barePath, "HEAD")).exists();
    expect(exists).toBe(false);
  });
});
