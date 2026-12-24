import { describe, test, expect, afterEach } from "bun:test";
import { join } from "path";
import { $ } from "bun";
import { gitCloneBare } from "../remotes.ts";
import { gitGetDefaultBranch, gitCurrentBranch } from "../refs.ts";
import {
  gitWorktreeAdd,
  gitWorktreeList,
  gitWorktreeRemove,
  isBranchCheckedOutInWorktree,
  gitCheckout,
  gitStatus,
  parseStatusPorcelain,
} from "../worktrees.ts";
import { GitError } from "../process.ts";
import {
  createTempDir,
  createLocalGitRepo,
  createBareClone,
} from "../../../test/helpers.ts";

describe("git", () => {
  let tempDir: Awaited<ReturnType<typeof createTempDir>>;

  afterEach(async () => {
    if (tempDir) await tempDir.cleanup();
  });

  test("gitWorktreeAdd sets an upstream on the worktree branch", async () => {
    tempDir = await createTempDir();
    const sourceRepo = join(tempDir.path, "source");
    await createLocalGitRepo(sourceRepo);
    const barePath = join(tempDir.path, "bare");
    await gitCloneBare(sourceRepo, barePath);
    const defaultBranch = await gitGetDefaultBranch(barePath);
    const worktreePath = join(tempDir.path, "wt-upstream");
    await gitWorktreeAdd(barePath, worktreePath, defaultBranch);

    const upstream = await $`git rev-parse --abbrev-ref --symbolic-full-name @{upstream}`
      .cwd(worktreePath)
      .text();
    expect(upstream.trim()).toBe(`origin/${defaultBranch}`);
  });

  test("gitWorktreeAdd creates worktree on existing branch", async () => {
    tempDir = await createTempDir();
    const sourceRepo = join(tempDir.path, "source");
    await createLocalGitRepo(sourceRepo);
    const barePath = join(tempDir.path, "bare");
    await createBareClone(sourceRepo, barePath);
    const defaultBranch = await gitGetDefaultBranch(barePath);
    const worktreePath = join(tempDir.path, "wt1");
    const actual = await gitWorktreeAdd(barePath, worktreePath, defaultBranch);
    expect(actual).toBe(defaultBranch);
    const list = await gitWorktreeList(barePath);
    expect(list.some((wt) => wt.branch === defaultBranch)).toBe(true);
  });

  test("gitWorktreeAdd creates new branch when it does not exist", async () => {
    tempDir = await createTempDir();
    const sourceRepo = join(tempDir.path, "source");
    await createLocalGitRepo(sourceRepo);
    const barePath = join(tempDir.path, "bare");
    await createBareClone(sourceRepo, barePath);
    const worktreePath = join(tempDir.path, "feat-new");
    const actual = await gitWorktreeAdd(barePath, worktreePath, "feat-new");
    expect(actual).toBe("feat-new");
    const list = await gitWorktreeList(barePath);
    expect(list.some((wt) => wt.branch === "feat-new")).toBe(true);
  });

  test("gitWorktreeAdd generates unique name on conflict", async () => {
    tempDir = await createTempDir();
    const sourceRepo = join(tempDir.path, "source");
    await createLocalGitRepo(sourceRepo);
    const barePath = join(tempDir.path, "bare");
    await createBareClone(sourceRepo, barePath);
    const defaultBranch = await gitGetDefaultBranch(barePath);
    const wt1 = join(tempDir.path, "wt1");
    await gitWorktreeAdd(barePath, wt1, defaultBranch);
    const wt2 = join(tempDir.path, "wt2");
    const actual = await gitWorktreeAdd(barePath, wt2, defaultBranch);
    expect(actual).not.toBe(defaultBranch);
    expect(actual).toMatch(new RegExp(`^${defaultBranch}-[a-f0-9]{7}$`));
  });

  test("gitWorktreeList parses worktree entries correctly", async () => {
    tempDir = await createTempDir();
    const sourceRepo = join(tempDir.path, "source");
    await createLocalGitRepo(sourceRepo);
    const barePath = join(tempDir.path, "bare");
    await createBareClone(sourceRepo, barePath);
    const defaultBranch = await gitGetDefaultBranch(barePath);
    const worktreePath = join(tempDir.path, "wt1");
    await gitWorktreeAdd(barePath, worktreePath, defaultBranch);
    const list = await gitWorktreeList(barePath);
    expect(list.length).toBeGreaterThanOrEqual(1);
    const wt = list.find((w) => w.path.includes("wt1"));
    expect(wt).toBeDefined();
    expect(wt!.branch).toBeDefined();
    expect(wt!.commit).toBeDefined();
  });

  test("gitWorktreeRemove removes worktree and prunes", async () => {
    tempDir = await createTempDir();
    const sourceRepo = join(tempDir.path, "source");
    await createLocalGitRepo(sourceRepo);
    const barePath = join(tempDir.path, "bare");
    await createBareClone(sourceRepo, barePath);
    const defaultBranch = await gitGetDefaultBranch(barePath);
    const worktreePath = join(tempDir.path, "wt-remove");
    await gitWorktreeAdd(barePath, worktreePath, defaultBranch);
    let list = await gitWorktreeList(barePath);
    expect(list.length).toBeGreaterThanOrEqual(1);
    await gitWorktreeRemove(barePath, worktreePath);
    list = await gitWorktreeList(barePath);
    expect(list.find((w) => w.path.includes("wt-remove"))).toBeUndefined();
  });

  test("isBranchCheckedOutInWorktree returns correct boolean", async () => {
    tempDir = await createTempDir();
    const sourceRepo = join(tempDir.path, "source");
    await createLocalGitRepo(sourceRepo);
    const barePath = join(tempDir.path, "bare");
    await createBareClone(sourceRepo, barePath);
    const defaultBranch = await gitGetDefaultBranch(barePath);
    const worktreePath = join(tempDir.path, "wt1");
    await gitWorktreeAdd(barePath, worktreePath, defaultBranch);
    const checkedOut = await isBranchCheckedOutInWorktree(barePath, defaultBranch);
    expect(checkedOut).toBe(true);
    const notCheckedOut = await isBranchCheckedOutInWorktree(
      barePath,
      "nonexistent"
    );
    expect(notCheckedOut).toBe(false);
  });

  test("gitCheckout switches branch", async () => {
    tempDir = await createTempDir();
    const sourceRepo = join(tempDir.path, "source");
    await createLocalGitRepo(sourceRepo);
    const barePath = join(tempDir.path, "bare");
    await createBareClone(sourceRepo, barePath);
    const defaultBranch = await gitGetDefaultBranch(barePath);
    const wtPath = join(tempDir.path, "wt");
    await gitWorktreeAdd(barePath, wtPath, defaultBranch);
    // Create feat-b in the bare repo without a worktree so it can be checked out freely
    await $`git branch feat-b`.cwd(barePath);
    await gitCheckout(wtPath, "feat-b");
    const current = await gitCurrentBranch(wtPath);
    expect(current).toBe("feat-b");
  });

  test("gitCheckout creates new branch with create flag", async () => {
    tempDir = await createTempDir();
    const sourceRepo = join(tempDir.path, "source");
    await createLocalGitRepo(sourceRepo);
    const barePath = join(tempDir.path, "bare");
    await createBareClone(sourceRepo, barePath);
    const defaultBranch = await gitGetDefaultBranch(barePath);
    const wtPath = join(tempDir.path, "wt");
    await gitWorktreeAdd(barePath, wtPath, defaultBranch);
    await gitCheckout(wtPath, "feat-create", true);
    const current = await gitCurrentBranch(wtPath);
    expect(current).toBe("feat-create");
  });

  test("gitCheckout on a nonexistent branch throws a GitError with structured fields", async () => {
    tempDir = await createTempDir();
    const sourceRepo = join(tempDir.path, "source");
    await createLocalGitRepo(sourceRepo);
    const barePath = join(tempDir.path, "bare");
    await createBareClone(sourceRepo, barePath);
    const defaultBranch = await gitGetDefaultBranch(barePath);
    const wtPath = join(tempDir.path, "wt");
    await gitWorktreeAdd(barePath, wtPath, defaultBranch);

    let thrown: unknown;
    try {
      await gitCheckout(wtPath, "does-not-exist");
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(GitError);
    const gitError = thrown as GitError;
    expect(gitError.command).toEqual(["checkout", "does-not-exist"]);
    expect(gitError.cwd).toBe(wtPath);
    expect(gitError.exitCode).not.toBe(0);
    expect(gitError.stderr.length).toBeGreaterThan(0);
  });

  test("gitWorktreeList throws a GitError when the bare repo path is not a git repository", async () => {
    tempDir = await createTempDir();
    const notARepo = join(tempDir.path, "not-a-repo");
    await Bun.write(join(notARepo, "placeholder.txt"), "");

    let thrown: unknown;
    try {
      await gitWorktreeList(notARepo);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(GitError);
    const gitError = thrown as GitError;
    expect(gitError.command).toEqual(["worktree", "list", "--porcelain"]);
    expect(gitError.cwd).toBe(notARepo);
    expect(gitError.exitCode).not.toBe(0);
  });

  test("gitStatus reports a clean worktree", async () => {
    tempDir = await createTempDir();
    const sourceRepo = join(tempDir.path, "source");
    await createLocalGitRepo(sourceRepo);
    expect(await gitStatus(sourceRepo)).toEqual({ staged: 0, unstaged: 0, untracked: 0 });
  });

  test("gitStatus counts staged, unstaged and untracked entries", async () => {
    tempDir = await createTempDir();
    const sourceRepo = join(tempDir.path, "source");
    await createLocalGitRepo(sourceRepo);

    // staged: a new file added to the index
    await Bun.write(join(sourceRepo, "staged.txt"), "new\n");
    await $`git add staged.txt`.cwd(sourceRepo);
    // unstaged: a tracked file modified in the worktree
    await Bun.write(join(sourceRepo, "README.md"), "# changed\n");
    // untracked: never added
    await Bun.write(join(sourceRepo, "loose.txt"), "loose\n");

    expect(await gitStatus(sourceRepo)).toEqual({ staged: 1, unstaged: 1, untracked: 1 });
  });
});

describe("parseStatusPorcelain", () => {
  test("empty output is clean", () => {
    expect(parseStatusPorcelain("")).toEqual({ staged: 0, unstaged: 0, untracked: 0 });
    expect(parseStatusPorcelain("\n")).toEqual({ staged: 0, unstaged: 0, untracked: 0 });
  });

  test("counts untracked entries", () => {
    expect(parseStatusPorcelain("?? a.txt\n?? b/\n")).toEqual({
      staged: 0,
      unstaged: 0,
      untracked: 2,
    });
  });

  test("separates staged from unstaged", () => {
    expect(parseStatusPorcelain("M  staged.txt\n M unstaged.txt\n")).toEqual({
      staged: 1,
      unstaged: 1,
      untracked: 0,
    });
  });

  test("counts a file that is both staged and unstaged in both columns", () => {
    expect(parseStatusPorcelain("MM both.txt\n")).toEqual({
      staged: 1,
      unstaged: 1,
      untracked: 0,
    });
  });

  test("treats a rename as staged", () => {
    expect(parseStatusPorcelain("R  old.txt -> new.txt\n")).toEqual({
      staged: 1,
      unstaged: 0,
      untracked: 0,
    });
  });

  test("counts an unmerged path in both columns", () => {
    expect(parseStatusPorcelain("UU conflict.txt\n")).toEqual({
      staged: 1,
      unstaged: 1,
      untracked: 0,
    });
  });
});
