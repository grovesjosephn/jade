import { fsRemove } from "./fs.ts";
import { GitError, realGitProcessRunner } from "./git-process.ts";
import { exitSaying, exits } from "./process.ts";
import { detectDefaultBranch } from "./git-discovery.ts";
import type { WorktreeAddOptions, WorktreeRemoveOptions } from "./git-backend.ts";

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
   * The branch's full name under refs/heads/ (`gitBranchNames` shortens it as
   * git does). Null when gitCurrentBranch has to say: on a detached HEAD, or a
   * branch whose name status or the bare repo could misread.
   */
  branch: string | null;
  tree: WorktreeStatus;
}

/**
 * Branch names only the worktree itself can shorten, because it may have a ref
 * of its own by that name (ORIG_HEAD, refs/bisect/bad); and "(detached)",
 * which is also how status shows a detached HEAD.
 */
const ASK_THE_WORKTREE = /^(\(detached\)|[A-Z_-]+|(bisect|worktree|rewritten)\/.*)$/;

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
  return { branch: ASK_THE_WORKTREE.test(head) ? null : head, tree };
}

/**
 * Clone a bare repository
 */
export async function gitCloneBare(url: string, destPath: string): Promise<void> {
  await realGitProcessRunner.run(["clone", "--bare", "--", url, destPath]);
  // `git clone --bare` omits the fetch refspec, so `git fetch` can't populate
  // refs/remotes/origin/*. Worktrees need those refs to pull updates from main.
  await realGitProcessRunner.run(
    ["config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"],
    { cwd: destPath }
  );
  // The refspec only says where fetched refs land — it doesn't create them. Until
  // something fetches, refs/remotes/origin/* is empty and every
  // `--set-upstream-to=origin/<branch>` in gitWorktreeAdd silently no-ops, leaving
  // worktrees with no upstream. Best-effort: the clone already succeeded, so a
  // remote that briefly can't be re-reached shouldn't fail the whole add.
  await realGitProcessRunner.run(["fetch", "origin"], { cwd: destPath, nothrow: true });
}

/**
 * Clone `url` as an ordinary (non-bare) repo at `destPath`, for a home clone
 * before a hub. A normal clone already has its fetch refspec and origin/HEAD.
 */
export async function gitCloneRepo(url: string, destPath: string): Promise<void> {
  await realGitProcessRunner.run(["clone", "--quiet", "--", url, destPath]);
}

/**
 * Remove a bare repository directory
 */
export async function gitRemoveBareRepo(barePath: string): Promise<void> {
  await fsRemove(barePath);
}

/**
 * Get the default branch name of a repository.
 *
 * In a bare repo (every `.bare/<app>`) HEAD is the default branch. In an
 * ordinary clone HEAD is whatever the user has checked out, so the clone's
 * default is detected instead (origin/HEAD, main, master), falling back to
 * HEAD only when none of those exist.
 */
export async function gitGetDefaultBranch(repoPath: string): Promise<string> {
  const { isBare, head } = await repoHead(repoPath);
  if (isBare === false) {
    const detected = await detectDefaultBranch(repoPath);
    if (detected) return detected;
  }
  if (head) return head;
  return await headOrFirstBranch(repoPath);
}

/**
 * One rev-parse for whether a repo is bare and which branch its HEAD is on,
 * plus the short names of `branches`. `head` is null when HEAD is detached or
 * its branch has no commits; `names` is null when a branch isn't in the repo.
 */
async function repoHead(
  repoPath: string,
  branches: string[] = []
): Promise<{ isBare: boolean | null; head: string | null; names: string[] | null }> {
  // Each option applies to the names after it: HEAD in full, the branches abbreviated.
  const abbreviated = branches.length > 0 ? ["--abbrev-ref", ...branches.map((b) => `refs/heads/${b}`)] : [];
  const { stdout, exitCode } = await realGitProcessRunner.run(
    ["rev-parse", "--is-bare-repository", "--symbolic-full-name", "HEAD", ...abbreviated],
    {
      cwd: repoPath,
      nothrow: true,
      // No such branch; or HEAD's has no commits, and then a bare repo's HEAD file is
      // taken for a path, which no option may follow.
      expected: exitSaying(128, /unknown revision|must come before non-option/),
    }
  );
  const [bare, head, ...names] = stdout.split("\n").filter(Boolean);
  return {
    isBare: bare === "true" ? true : bare === "false" ? false : null,
    head: head?.startsWith("refs/heads/") ? head.slice("refs/heads/".length) : null,
    names: exitCode === 0 && names.length === branches.length ? names : null,
  };
}

/** What a bare repo says about its branches, asked in one call */
export interface BranchNames {
  /** The branch HEAD is on; null when that takes more than one question (use getDefaultBranch) */
  defaultBranch: string | null;
  /**
   * Each branch as `git rev-parse --abbrev-ref HEAD` prints it in a worktree
   * on it: its name, or `heads/<name>` when a tag or remote has the same one.
   */
  names: Map<string, string>;
}

/**
 * The default branch of a bare repo and the short names of `branches`. Null
 * when it can't tell, e.g. because one of the branches isn't in this repo.
 */
export async function gitBranchNames(bareRepoPath: string, branches: string[]): Promise<BranchNames | null> {
  const { isBare, head, names } = await repoHead(bareRepoPath, branches);
  if (!names) return null;
  return { defaultBranch: isBare ? head : null, names: new Map(branches.map((b, i) => [b, names[i]!])) };
}

/** HEAD's branch, or a guess from the local branch list when HEAD names none */
async function headOrFirstBranch(repoPath: string): Promise<string> {
  try {
    const { stdout } = await realGitProcessRunner.run(["symbolic-ref", "HEAD"], {
      cwd: repoPath,
      // A detached HEAD; without --quiet git says so with its general 128.
      expected: exitSaying(128, /is not a symbolic ref/),
    });
    return stdout.trim().replace("refs/heads/", "");
  } catch {
    const { stdout: branches } = await realGitProcessRunner.run(["branch"], { cwd: repoPath });

    if (branches.includes("main")) return "main";
    if (branches.includes("master")) return "master";
    if (branches.includes("develop")) return "develop";
    if (branches.includes("trunk")) return "trunk";

    const firstBranch = branches.trim().split("\n")[0];
    const branchName = firstBranch?.replace(/^\*?\s*/, "").trim();

    if (!branchName) {
      throw new Error("No branches found in repository");
    }

    return branchName;
  }
}

/**
 * Whether a fully-qualified ref (e.g. refs/heads/main) exists in a repository.
 * show-ref matches the exact name; rev-parse would also resolve suffixes like
 * `refs/remotes/origin/HEAD~1`.
 */
async function refExists(repoPath: string, ref: string): Promise<boolean> {
  const { exitCode } = await realGitProcessRunner.run(["show-ref", "--verify", "--quiet", ref], {
    cwd: repoPath,
    nothrow: true,
    expected: exits(1),
  });
  return exitCode === 0;
}

/**
 * Whether `ancestor` is reachable from `descendant` (true when they're equal).
 */
async function isAncestor(repoPath: string, ancestor: string, descendant: string): Promise<boolean> {
  const { exitCode } = await realGitProcessRunner.run(["merge-base", "--is-ancestor", ancestor, descendant], {
    cwd: repoPath,
    nothrow: true,
    expected: exits(1),
  });
  return exitCode === 0;
}

/**
 * Bring a worktree's checked-out branch up to origin/<branch> when that's a
 * pure fast-forward. Never merges or rewrites: a branch that's ahead stays as
 * is, and one that has diverged is reported for the caller to surface.
 */
export async function gitFastForwardToOrigin(
  cwd: string,
  branch: string
): Promise<"updated" | "up-to-date" | "diverged" | "no-upstream"> {
  const upstream = `refs/remotes/origin/${branch}`;
  if (!(await refExists(cwd, upstream))) return "no-upstream";
  if (await isAncestor(cwd, upstream, "HEAD")) return "up-to-date";
  if (!(await isAncestor(cwd, "HEAD", upstream))) return "diverged";
  await realGitProcessRunner.run(["merge", "--ff-only", upstream], { cwd });
  return "updated";
}

/**
 * Whether git can resolve a revision expression (tag, SHA, `x~2`) to a commit.
 */
async function commitExists(repoPath: string, rev: string): Promise<boolean> {
  const { exitCode } = await realGitProcessRunner.run(["rev-parse", "--verify", "--quiet", `${rev}^{commit}`], {
    cwd: repoPath,
    nothrow: true,
    expected: exits(1),
  });
  return exitCode === 0;
}

/**
 * Resolve a user-supplied start point to something `git worktree add` accepts.
 *
 * When both a local <name> and origin/<name> exist, take whichever has the other
 * in its history: origin when the local branch is merely behind (fetches only
 * move origin/*), local when it has commits origin lacks (unpushed work in a
 * worktree). If they've diverged, local wins so no local work is dropped.
 * Anything else git can resolve to a commit (a tag, a SHA, an explicit
 * `origin/x`) is accepted as-is.
 */
export async function resolveStartPoint(bareRepoPath: string, from: string): Promise<string> {
  const local = await refExists(bareRepoPath, `refs/heads/${from}`);
  const remote = await refExists(bareRepoPath, `refs/remotes/origin/${from}`);
  if (local && remote) {
    return (await isAncestor(bareRepoPath, `refs/heads/${from}`, `refs/remotes/origin/${from}`))
      ? `origin/${from}`
      : from;
  }
  if (remote) return `origin/${from}`;
  if (local) return from;
  if (await commitExists(bareRepoPath, from)) return from;
  throw new Error(`start point '${from}' not found`);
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
 * List branch names in a bare repository: local heads plus origin's
 * remote-tracking branches, deduplicated by short name (origin/x -> x).
 */
export async function gitListBranches(bareRepoPath: string): Promise<string[]> {
  const { stdout } = await realGitProcessRunner.run(
    ["for-each-ref", "--format=%(refname)", "refs/heads", "refs/remotes/origin"],
    { cwd: bareRepoPath }
  );

  const names = new Set<string>();
  for (const line of stdout.split("\n")) {
    const ref = line.trim();
    if (ref.startsWith("refs/heads/")) {
      names.add(ref.slice("refs/heads/".length));
    } else if (ref.startsWith("refs/remotes/origin/")) {
      const name = ref.slice("refs/remotes/origin/".length);
      if (name !== "HEAD") names.add(name);
    }
  }
  return [...names].sort();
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
 * Generate a unique branch name with a short hash suffix
 * @param bareRepoPath - Path to the bare repository
 * @param baseName - Base name for the branch
 */
export async function generateUniqueBranchName(bareRepoPath: string, baseName: string): Promise<string> {
  const { stdout: result } = await realGitProcessRunner.run(["rev-parse", "HEAD"], { cwd: bareRepoPath });
  const shortHash = result.trim().substring(0, 7);
  return `${baseName}-${shortHash}`;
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

/**
 * Get current branch name
 */
export async function gitCurrentBranch(cwd: string): Promise<string> {
  const { stdout } = await realGitProcessRunner.run(["rev-parse", "--abbrev-ref", "HEAD"], { cwd });
  return stdout.trim();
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

/**
 * Fetch all remotes for a bare repository
 */
export async function gitFetch(bareRepoPath: string): Promise<void> {
  await realGitProcessRunner.run(["fetch", "--all", "--prune"], { cwd: bareRepoPath });
}

/**
 * Fast-forward pull in a worktree directory
 */
export async function gitPullFF(cwd: string): Promise<void> {
  const { stdout } = await realGitProcessRunner.run(["rev-parse", "--abbrev-ref", "HEAD"], { cwd });
  const branch = stdout.trim();
  await realGitProcessRunner.run(["pull", "--ff-only", "--prune", "origin", branch], { cwd });
}

/**
 * Merge a branch from origin into the currently checked out branch of a worktree.
 * Assumes refs/remotes/origin/<branch> is already current — call gitFetch first.
 * Throws (leaving the worktree mid-merge, for manual resolution) on conflict.
 */
export async function gitMergeBranch(cwd: string, branch: string): Promise<"merged" | "up-to-date"> {
  const { stdout } = await realGitProcessRunner.run(["merge", "--no-edit", `origin/${branch}`], { cwd });
  return /already up to date/i.test(stdout) ? "up-to-date" : "merged";
}

/**
 * Delete a branch in a repository
 */
export async function gitDeleteBranch(
  cwd: string,
  branch: string,
  force: boolean = false
): Promise<void> {
  if (force) {
    await realGitProcessRunner.run(["branch", "-D", branch], { cwd });
  } else {
    await realGitProcessRunner.run(["branch", "-d", branch], {
      cwd,
      // The refusal `-d` exists for; callers report the branch as kept.
      expected: exitSaying(1, /not fully merged/),
    });
  }
}

/**
 * Create a brand-new local repository: an empty bare repo, its first worktree
 * on `branch`, and one empty commit. The commit matters: a worktree added to
 * a repo with no commits becomes an unrelated orphan branch, so without it
 * the first `jade new` would branch off nothing.
 *
 * All-or-nothing: if any step fails (most often no git identity for the
 * commit), the bare repo and worktree are removed again.
 */
export async function gitInitRepo(bareRepoPath: string, worktreePath: string, branch: string): Promise<void> {
  try {
    await realGitProcessRunner.run(["init", "--quiet", "--bare", "-b", branch, bareRepoPath]);
    await realGitProcessRunner.run(["worktree", "add", "--quiet", "-b", branch, worktreePath], {
      cwd: bareRepoPath,
    });
    await realGitProcessRunner.run(["commit", "--quiet", "--allow-empty", "-m", "Initial commit"], {
      cwd: worktreePath,
    });
  } catch (error) {
    await fsRemove(worktreePath);
    await fsRemove(bareRepoPath);
    throw error;
  }
}

/** Whether the repo has a local branch named `branch` (remote-tracking ones don't count) */
export async function gitHasLocalBranch(bareRepoPath: string, branch: string): Promise<boolean> {
  const { exitCode } = await realGitProcessRunner.run(
    ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`],
    { cwd: bareRepoPath, nothrow: true, expected: exits(1) }
  );
  return exitCode === 0;
}

/**
 * The repo's `origin` remote, or null when it has none. Apps made with `jade
 * create` have none until `jade publish`, and their bare repo is then the only
 * copy. `url` is null when the remote is configured with an empty one.
 */
export async function gitOrigin(bareRepoPath: string): Promise<{ url: string | null } | null> {
  const { stdout, exitCode } = await realGitProcessRunner.run(["config", "--get", "remote.origin.url"], {
    cwd: bareRepoPath,
    nothrow: true,
    expected: exits(1),
  });
  return exitCode === 0 ? { url: stdout.trim() || null } : null;
}

export async function gitHasOrigin(bareRepoPath: string): Promise<boolean> {
  return (await gitOrigin(bareRepoPath)) !== null;
}

/**
 * The URL `origin` points at, or null when there's no origin remote.
 */
export async function gitOriginUrl(bareRepoPath: string): Promise<string | null> {
  return (await gitOrigin(bareRepoPath))?.url ?? null;
}

/**
 * Where a worktree's HEAD stands against the app's default branch.
 */
export interface BaseComparison {
  /** The ref compared against, e.g. "origin/main" (the bare repo's own "main" when it has no origin) */
  ref: string;
  /** Commits on `ref` that HEAD lacks */
  behind: number;
  /** Commits on HEAD that `ref` lacks */
  ahead: number;
  /** False when HEAD and `ref` share no commit at all, which means `origin` isn't this app's repository */
  related: boolean;
}

/**
 * Names rev-list would read as more than a ref (`main~1`, `a..b`), or guess a
 * commit from when there's no such ref (`x-1-gabc1234`, `git describe` output).
 */
const NOT_JUST_A_REF = /[\s~^:?*[\\]|\.\.|@\{|-g[0-9a-f]+$/i;

/**
 * Commits on each side of `<ref>...HEAD`: `behind` only on `ref`, `ahead` only
 * on HEAD. Null when git can't count them: no such ref, or no commits yet.
 */
async function countAgainst(cwd: string, ref: string): Promise<{ behind: number; ahead: number } | null> {
  if (NOT_JUST_A_REF.test(ref) && !(await refExists(cwd, ref))) return null;
  const { stdout, exitCode } = await realGitProcessRunner.run(
    ["rev-list", "--left-right", "--count", `${ref}...HEAD`, "--"],
    { cwd, nothrow: true, expected: exitSaying(128, /bad revision/) }
  );
  if (exitCode !== 0) return null;
  const [behindText, aheadText] = stdout.trim().split(/\s+/);
  const behind = Number(behindText);
  const ahead = Number(aheadText);
  return Number.isInteger(behind) && Number.isInteger(ahead) ? { behind, ahead } : null;
}

/**
 * Compare a worktree's HEAD with the app's default branch, using whatever the
 * last fetch left in `refs/remotes/origin/*` (no network). The bare repo's own
 * branch is the fallback when there is no `origin` ref to compare with.
 *
 * Returns null when there is nothing to compare against: no such ref, or a
 * worktree with no commits.
 */
export async function gitCompareToBase(cwd: string, baseBranch: string): Promise<BaseComparison | null> {
  // Counting fails when the ref is missing, so whether it exists is only asked then.
  let ref = `refs/remotes/origin/${baseBranch}`;
  let counts = await countAgainst(cwd, ref);
  if (!counts && !(await refExists(cwd, ref))) {
    ref = `refs/heads/${baseBranch}`;
    counts = await countAgainst(cwd, ref);
  }
  if (!counts) return null;
  const { behind, ahead } = counts;

  // One side empty means one is an ancestor of the other, so they are related.
  // Only a branch with commits on both sides can have no common ancestor.
  let related = true;
  if (behind > 0 && ahead > 0) {
    const { exitCode: mergeBase } = await realGitProcessRunner.run(["merge-base", ref, "HEAD"], {
      cwd,
      nothrow: true,
      expected: exits(1),
    });
    related = mergeBase === 0;
  }

  return { ref: ref.replace(/^refs\/(heads|remotes)\//, ""), behind, ahead, related };
}

/**
 * Local branches holding commits that no remote-tracking branch contains, i.e.
 * work that exists only in this bare repo. Uses the last fetch's view of origin.
 */
export async function gitUnpushedBranches(bareRepoPath: string): Promise<string[]> {
  const { stdout } = await realGitProcessRunner.run(
    ["for-each-ref", "--format=%(refname:short)", "refs/heads"],
    { cwd: bareRepoPath }
  );
  const unpushed: string[] = [];
  for (const branch of stdout.split("\n").map((l) => l.trim()).filter(Boolean)) {
    const { stdout: ahead } = await realGitProcessRunner.run(
      ["rev-list", "--max-count=1", `refs/heads/${branch}`, "--not", "--remotes"],
      { cwd: bareRepoPath }
    );
    if (ahead.trim()) unpushed.push(branch);
  }
  return unpushed;
}

/**
 * Connect a local-only repo to a new, empty remote: add `origin` with the
 * fetch refspec `jade add` sets on clone, push `branches` with upstream
 * tracking (stored in the bare repo's config, so every worktree sees it), then
 * fetch and record origin/HEAD.
 *
 * If the push fails, the remote is removed again, leaving the repo local-only
 * so the publish can simply be retried.
 */
export async function gitPublish(bareRepoPath: string, url: string, branches: string[]): Promise<void> {
  const run = (args: string[]) => realGitProcessRunner.run(args, { cwd: bareRepoPath });
  await run(["remote", "add", "origin", url]);
  try {
    await run(["config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"]);
    await run(["push", "--quiet", "-u", "origin", ...branches]);
  } catch (error) {
    await realGitProcessRunner.run(["remote", "remove", "origin"], { cwd: bareRepoPath, nothrow: true });
    throw error;
  }
  await run(["fetch", "--quiet", "origin"]);
  await realGitProcessRunner.run(["remote", "set-head", "origin", "--auto"], { cwd: bareRepoPath, nothrow: true });
}
