import { describe, test, expect, afterEach } from "bun:test";
import { join } from "path";
import { existsSync } from "fs";
import { createMockGitBackend } from "../mock-git-backend.ts";
import { createTempDir } from "../helpers.ts";

describe("createMockGitBackend", () => {
  let tempDir: Awaited<ReturnType<typeof createTempDir>> | undefined;
  afterEach(async () => {
    if (tempDir) await tempDir.cleanup();
    tempDir = undefined;
  });

  test('worktreeAdd with onConflict "refuse" throws for a checked-out branch and changes nothing', async () => {
    tempDir = await createTempDir();
    const { git, getState, seedState } = createMockGitBackend();
    const bare = join(tempDir.path, "bare");
    seedState(bare, { branches: new Set(["main", "feat"]) });
    const first = join(tempDir.path, "wt1");
    await git.worktreeAdd(bare, first, "feat");

    const second = join(tempDir.path, "wt2");
    await expect(git.worktreeAdd(bare, second, "feat", { onConflict: "refuse" })).rejects.toThrow(
      `Branch 'feat' is already checked out at ${first}`
    );
    expect(existsSync(second)).toBe(false);
    expect([...getState(bare)!.worktrees.keys()]).toEqual([first]);
    expect([...getState(bare)!.branches].sort()).toEqual(["feat", "main"]);
  });

  test("worktreeAdd still suffixes by default", async () => {
    tempDir = await createTempDir();
    const { git, seedState } = createMockGitBackend();
    const bare = join(tempDir.path, "bare");
    seedState(bare, { branches: new Set(["main", "feat"]) });
    await git.worktreeAdd(bare, join(tempDir.path, "wt1"), "feat");
    expect(await git.worktreeAdd(bare, join(tempDir.path, "wt2"), "feat")).toBe("feat-mock");
  });

  test("worktreeRemove refuses a dirty worktree unless forced, then deletes its directory", async () => {
    tempDir = await createTempDir();
    const { git, getState, seedState } = createMockGitBackend();
    const bare = join(tempDir.path, "bare");
    seedState(bare);
    const wt = join(tempDir.path, "wt");
    await git.worktreeAdd(bare, wt, "main");
    getState(bare)!.statuses.set(wt, { staged: 0, unstaged: 0, untracked: 1 });

    await expect(git.worktreeRemove(bare, wt)).rejects.toThrow(/use --force/);
    expect(existsSync(wt)).toBe(true);

    await git.worktreeRemove(bare, wt, { force: true });
    expect(existsSync(wt)).toBe(false);
    expect(getState(bare)!.worktrees.has(wt)).toBe(false);
  });
});
