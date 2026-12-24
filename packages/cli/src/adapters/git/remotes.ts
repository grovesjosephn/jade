import { fsRemove } from "../fs.ts";
import { exits } from "../process.ts";
import { realGitProcessRunner } from "./process.ts";
import { isAncestor, refExists } from "./refs.ts";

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
