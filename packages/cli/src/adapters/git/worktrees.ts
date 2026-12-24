import { fsExists } from "../fs.ts";
import { exitSaying, exits } from "../process.ts";
import { GitError, realGitProcessRunner } from "./process.ts";
import { generateUniqueBranchName, gitGetDefaultBranch, refExists, resolveStartPoint } from "./refs.ts";

export interface WorktreeAddOptions {
  /** Start point for a branch that doesn't exist yet locally or on origin */
  from?: string;
  /**
   * When the branch can't be used as-is (checked out in another worktree, or a
   * name clash like test vs test/x): "suffix" (the default) creates
   * `<branch>-<hash>` instead and returns that name; "refuse" throws.
   */
  onConflict?: "suffix" | "refuse";
}

export interface WorktreeRemoveOptions {
  /** Remove the worktree even if it has uncommitted changes (`git worktree remove --force`) */
  force?: boolean;
}

export interface WorktreeInfo {
  path: string;
  branch: string;
  commit: string;
}

export interface WorktreeStatus {
  staged: number;
  unstaged: number;
  untracked: number;
}

/**
 * Count staged / unstaged / untracked entries in a worktree.
 *
 * Uses the default --untracked-files=normal so an untracked directory collapses
 * to a single entry instead of enumerating every file beneath it. A file can be
 * both staged and unstaged (porcelain "MM") and is counted in both — that
 * distinction is the useful part.
 */
export function parseStatusPorcelain(output: string): WorktreeStatus {
  const status: WorktreeStatus = { staged: 0, unstaged: 0, untracked: 0 };

  for (const line of output.split("\n")) {
    // Porcelain v1 lines are "XY path"; anything shorter isn't an entry.
    if (line.length < 3) continue;

    const x = line[0]!;
    const y = line[1]!;

    if (x === "?" && y === "?") {
      status.untracked++;
      continue;
    }

    if (x !== " ") status.staged++;
    if (y !== " ") status.unstaged++;
  }

  return status;
}

/** What one `git status` says about a worktree: where HEAD is, and its changes */
export interface CheckoutState {
  /**
   * The branch, as gitCurrentBranch names it. Null when that has to say: on a
   * detached HEAD, which status shows as "(detached)", also a legal branch name.
   */
  branch: string | null;
  tree: WorktreeStatus;
}

/**
 * Parse `git status --porcelain=v2 --branch`. The counts are the ones
 * parseStatusPorcelain gives for v1. Null when HEAD's branch has no commits
 * yet, or the output has no branch header.
 */
function parseCheckoutState(output: string): CheckoutState | null {
  const tree: WorktreeStatus = { staged: 0, unstaged: 0, untracked: 0 };
  let head: string | null = null;

  for (const line of output.split("\n")) {
    if (line === "# branch.oid (initial)") return null;
    if (line.startsWith("# branch.head ")) head = line.slice("# branch.head ".length);
    else if (line.startsWith("? ")) tree.untracked++;
    // Changed, renamed and unmerged entries: "<1|2|u> XY ...", with "." for no change.
    else if (/^[12u] /.test(line)) {
      if (line[2] !== ".") tree.staged++;
      if (line[3] !== ".") tree.unstaged++;
    }
  }

  if (!head) return null;
  return { branch: head === "(detached)" ? null : head, tree };
}

/**
 * Add a worktree from a bare repository
 * @param bareRepoPath - Path to the bare repository
 * @param worktreePath - Absolute path where the worktree should be created
 * @param branch - Optional branch name to checkout or create
 * @param options - `from`: start point for a branch that doesn't exist yet,
 *   resolved via resolveStartPoint; ignored when the branch already exists.
 *   `onConflict`: what to do when `branch` can't be used as-is (checked out in
 *   another worktree, or a name clash like test vs test/x): "suffix" (default)
 *   makes `<branch>-<hash>` instead, "refuse" throws.
 * @returns The actual branch name used (may differ from input if conflict occurred)
 */
export async function gitWorktreeAdd(
  bareRepoPath: string,
  worktreePath: string,
  branch?: string,
  options: WorktreeAddOptions = {}
): Promise<string | undefined> {
  const run = (args: string[]) => realGitProcessRunner.run(args, { cwd: bareRepoPath });
  const refuse = options.onConflict === "refuse";
  // Best-effort: only succeeds if origin/<upstream> exists on the remote
  const setUpstream = (upstream: string, local: string) =>
    realGitProcessRunner.run(["branch", `--set-upstream-to=origin/${upstream}`, local], {
      cwd: worktreePath,
      nothrow: true,
      expected: exitSaying(128, /requested upstream branch .* does not exist/),
    });
  // A branch that already exists keeps the upstream it has; one is only added
  // when it has none (every branch of a fresh `clone --bare` starts that way).
  const setUpstreamIfMissing = async (local: string) => {
    if (!(await hasUpstreamConfig(bareRepoPath, local))) await setUpstream(local, local);
  };

  if (!branch) {
    // No branch specified, use the repository's default branch
    const defaultBranch = await gitGetDefaultBranch(bareRepoPath);
    try {
      await run(["worktree", "add", worktreePath, defaultBranch]);
    } catch (error) {
      if (refuse) throw await conflictError(bareRepoPath, defaultBranch, error);
      throw error;
    }
    await setUpstreamIfMissing(defaultBranch);
    return defaultBranch;
  }

  if (await refExists(bareRepoPath, `refs/heads/${branch}`)) {
    // Branch exists locally - try to check it out
    try {
      await run(["worktree", "add", worktreePath, branch]);
      await setUpstreamIfMissing(branch);
      return branch;
    } catch (error) {
      if (refuse) throw await conflictError(bareRepoPath, branch, error);
      // Already checked out in another worktree (or another conflict):
      // create a uniquely named branch from it instead
      const uniqueName = await generateUniqueBranchName(bareRepoPath, branch);
      await run(["worktree", "add", "-b", uniqueName, worktreePath, branch]);
      await setUpstream(branch, uniqueName);
      return uniqueName;
    }
  }

  if (await refExists(bareRepoPath, `refs/remotes/origin/${branch}`)) {
    // Only on origin (e.g. pushed by someone else after the clone): create the
    // local branch from it, tracking it, so the worktree has the real content
    try {
      await run(["worktree", "add", "--track", "-b", branch, worktreePath, `origin/${branch}`]);
      return branch;
    } catch (error) {
      if (refuse) throw await conflictError(bareRepoPath, branch, error);
      // Hierarchical conflict like test vs test/something
      const uniqueName = await generateUniqueBranchName(bareRepoPath, branch);
      await run(["worktree", "add", "--no-track", "-b", uniqueName, worktreePath, `origin/${branch}`]);
      await setUpstream(branch, uniqueName);
      return uniqueName;
    }
  }

  // New branch. With an explicit start point, don't let git's autoSetupMerge
  // make it track the start point (e.g. origin/develop): `git push` would then
  // target the wrong branch.
  const startArgs = options.from
    ? ["--no-track", await resolveStartPoint(bareRepoPath, options.from)]
    : [];
  const createArgs = (name: string) => {
    const [noTrack, startPoint] = startArgs;
    return noTrack
      ? ["worktree", "add", noTrack, "-b", name, worktreePath, startPoint!]
      : ["worktree", "add", "-b", name, worktreePath];
  };

  try {
    await run(createArgs(branch));
    return branch;
  } catch (error) {
    if (refuse) throw await conflictError(bareRepoPath, branch, error);
    // Failed to create (hierarchical conflict like test vs test/something)
    const uniqueName = await generateUniqueBranchName(bareRepoPath, branch);
    await run(createArgs(uniqueName));
    return uniqueName;
  }
}

/** Whether a local branch has an upstream configured (branch.<name>.remote) */
async function hasUpstreamConfig(repoPath: string, branch: string): Promise<boolean> {
  const { exitCode } = await realGitProcessRunner.run(["config", "--get", `branch.${branch}.remote`], {
    cwd: repoPath,
    nothrow: true,
    expected: exits(1),
  });
  return exitCode === 0;
}

/**
 * The error gitWorktreeAdd throws under onConflict "refuse": names the
 * worktree holding the branch when that's the reason, otherwise passes on
 * git's own message.
 */
async function conflictError(bareRepoPath: string, branch: string, cause: unknown): Promise<Error> {
  const holder = (await gitWorktreeList(bareRepoPath).catch(() => [])).find((wt) => wt.branch === branch);
  if (holder) {
    return new Error(`Branch '${branch}' is already checked out at ${holder.path}`, { cause });
  }
  const detail =
    cause instanceof GitError
      ? cause.stderr.trim().split("\n")[0]?.replace(/^fatal:\s*/, "")
      : cause instanceof Error
        ? cause.message
        : String(cause);
  return new Error(`Can't use branch '${branch}'${detail ? `: ${detail}` : ""}`, { cause });
}

/**
 * List all worktrees for a bare repository
 */
export async function gitWorktreeList(bareRepoPath: string): Promise<WorktreeInfo[]> {
  const { stdout: result } = await realGitProcessRunner.run(["worktree", "list", "--porcelain"], {
    cwd: bareRepoPath,
  });

  const worktrees: WorktreeInfo[] = [];
  const lines = result.split("\n");
  let current: Partial<WorktreeInfo> = {};

  for (const line of lines) {
    if (line.startsWith("worktree ")) {
      current.path = line.substring(9);
    } else if (line.startsWith("branch ")) {
      current.branch = line.substring(7).replace("refs/heads/", "");
    } else if (line.startsWith("HEAD ")) {
      current.commit = line.substring(5);
    } else if (line.startsWith("bare")) {
      // Bare repo worktree - skip it
      current = {};
    } else if (line === "" && current.path) {
      // Only add if we have required fields
      if (current.path && current.branch && current.commit) {
        worktrees.push(current as WorktreeInfo);
      }
      current = {};
    }
  }

  // Handle last entry if file doesn't end with newline
  if (current.path && current.branch && current.commit) {
    worktrees.push(current as WorktreeInfo);
  }

  return worktrees;
}

/**
 * Remove a worktree from a bare repository
 * @param bareRepoPath - Path to the bare repository
 * @param worktreePath - Absolute path to the worktree to remove
 * @param options - `force`: remove it even with uncommitted changes
 */
export async function gitWorktreeRemove(
  bareRepoPath: string,
  worktreePath: string,
  options: WorktreeRemoveOptions = {}
): Promise<void> {
  // Without --force git refuses a worktree with uncommitted changes (ignored
  // files don't count), so nothing unsaved is lost by accident.
  const force = options.force ? ["--force"] : [];
  await realGitProcessRunner.run(["worktree", "remove", ...force, worktreePath], { cwd: bareRepoPath });
  await realGitProcessRunner.run(["worktree", "prune"], { cwd: bareRepoPath });
}

/**
 * Check if a branch is currently checked out in any worktree
 * @param bareRepoPath - Path to the bare repository
 * @param branch - Branch name to check
 */
export async function isBranchCheckedOutInWorktree(bareRepoPath: string, branch: string): Promise<boolean> {
  const worktrees = await gitWorktreeList(bareRepoPath);
  return worktrees.some((wt) => wt.branch === branch);
}

/**
 * Checkout a branch
 */
export async function gitCheckout(
  cwd: string,
  branch: string,
  create: boolean = false
): Promise<void> {
  if (create) {
    await realGitProcessRunner.run(["checkout", "-b", branch], { cwd });
  } else {
    await realGitProcessRunner.run(["checkout", branch], { cwd });
  }
}

/** What checking out a branch would abandon in a worktree whose tree is clean */
export interface CheckoutHazard {
  /** The git operation in progress ("rebase", "merge", ...), or null */
  operation: string | null;
  /** Commits on HEAD that no branch, tag or remote-tracking branch contains */
  unreachable: number;
}

/** Files git keeps in the worktree's git directory while an operation is unfinished */
const OPERATION_FILES = [
  ["rebase-merge", "rebase"],
  ["rebase-apply", "rebase"],
  ["MERGE_HEAD", "merge"],
  ["CHERRY_PICK_HEAD", "cherry-pick"],
  ["REVERT_HEAD", "revert"],
  ["sequencer", "cherry-pick or revert"],
  ["BISECT_LOG", "bisect"],
] as const;

/** `git checkout <branch>` goes ahead in both cases, so callers have to ask first. */
export async function gitCheckoutHazard(cwd: string): Promise<CheckoutHazard> {
  const { stdout: paths } = await realGitProcessRunner.run(
    ["rev-parse", "--path-format=absolute", ...OPERATION_FILES.flatMap(([file]) => ["--git-path", file])],
    { cwd }
  );
  let operation: string | null = null;
  for (const [i, path] of paths.trimEnd().split("\n").entries()) {
    if (await fsExists(path)) {
      operation = OPERATION_FILES[i]![1];
      break;
    }
  }
  const { stdout: count } = await realGitProcessRunner.run(
    ["rev-list", "--count", "HEAD", "--not", "--branches", "--tags", "--remotes"],
    { cwd }
  );
  return { operation, unreachable: Number(count.trim()) };
}

/**
 * Get the working-tree state of a worktree
 */
export async function gitStatus(cwd: string): Promise<WorktreeStatus> {
  const { stdout } = await realGitProcessRunner.run(["status", "--porcelain"], { cwd });
  return parseStatusPorcelain(stdout);
}

/**
 * The branch and working-tree state of a worktree in one call. Null when it
 * can't answer both (no commits yet, or git failed): ask gitCurrentBranch and
 * gitStatus, which fail separately and say why.
 */
export async function gitCheckoutState(cwd: string): Promise<CheckoutState | null> {
  const { stdout, exitCode } = await realGitProcessRunner.run(
    // Counting commits against the upstream is slow in a big repo, and nothing here shows it.
    ["status", "--porcelain=v2", "--branch", "--no-ahead-behind"],
    { cwd, nothrow: true }
  );
  return exitCode === 0 ? parseCheckoutState(stdout) : null;
}

/**
 * Commit changes
 */
export async function gitCommit(cwd: string, message: string): Promise<void> {
  await realGitProcessRunner.run(["commit", "-m", message], { cwd });
}

/**
 * Add files to staging
 */
export async function gitAdd(cwd: string, files: string[]): Promise<void> {
  await realGitProcessRunner.run(["add", ...files], { cwd });
}

/**
 * Check if a branch exists in worktrees
 */
export async function isBranchCheckedOut(cwd: string, branch: string): Promise<boolean> {
  const worktrees = await gitWorktreeList(cwd);
  return worktrees.some((wt) => wt.branch === branch);
}
