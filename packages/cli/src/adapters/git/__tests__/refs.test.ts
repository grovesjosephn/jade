import { describe, test, expect, afterEach } from "bun:test";
import { join } from "path";
import { gitGetDefaultBranch, generateUniqueBranchName, gitCurrentBranch, gitDeleteBranch } from "../refs.ts";
import { gitWorktreeAdd, gitWorktreeList, gitWorktreeRemove } from "../worktrees.ts";
import { createTempDir, createLocalGitRepo, createBareClone } from "../../../test/helpers.ts";

describe("git refs", () => {
  let tempDir: Awaited<ReturnType<typeof createTempDir>>;

  afterEach(async () => {
    if (tempDir) await tempDir.cleanup();
  });

  test("gitGetDefaultBranch detects default branch", async () => {
    tempDir = await createTempDir();
    const sourceRepo = join(tempDir.path, "source");
    await createLocalGitRepo(sourceRepo);
    const barePath = join(tempDir.path, "bare");
    await createBareClone(sourceRepo, barePath);
    const branch = await gitGetDefaultBranch(barePath);
    expect(["main", "master"]).toContain(branch);
  });

  test("generateUniqueBranchName returns base-hash format", async () => {
    tempDir = await createTempDir();
    const sourceRepo = join(tempDir.path, "source");
    await createLocalGitRepo(sourceRepo);
    const barePath = join(tempDir.path, "bare");
    await createBareClone(sourceRepo, barePath);
    const name = await generateUniqueBranchName(barePath, "feat");
    expect(name).toMatch(/^feat-[a-f0-9]{7}$/);
  });

  test("gitCurrentBranch returns current branch name", async () => {
    tempDir = await createTempDir();
    const sourceRepo = join(tempDir.path, "source");
    await createLocalGitRepo(sourceRepo);
    const barePath = join(tempDir.path, "bare");
    await createBareClone(sourceRepo, barePath);
    const defaultBranch = await gitGetDefaultBranch(barePath);
    const wtPath = join(tempDir.path, "wt");
    await gitWorktreeAdd(barePath, wtPath, defaultBranch);
    const current = await gitCurrentBranch(wtPath);
    expect(current).toBe(defaultBranch);
  });

  test("gitDeleteBranch deletes a branch", async () => {
    tempDir = await createTempDir();
    const sourceRepo = join(tempDir.path, "source");
    await createLocalGitRepo(sourceRepo);
    const barePath = join(tempDir.path, "bare");
    await createBareClone(sourceRepo, barePath);
    const defaultBranch = await gitGetDefaultBranch(barePath);
    const mainWt = join(tempDir.path, "main");
    const featWt = join(tempDir.path, "feat");
    await gitWorktreeAdd(barePath, mainWt, defaultBranch);
    await gitWorktreeAdd(barePath, featWt, "to-delete");
    // Must remove the worktree before the branch can be deleted
    await gitWorktreeRemove(barePath, featWt);
    await gitDeleteBranch(mainWt, "to-delete");
    const list = await gitWorktreeList(barePath);
    expect(list.some((w) => w.branch === "to-delete")).toBe(false);
  });
});
