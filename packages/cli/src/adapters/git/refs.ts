import { exitSaying, exits } from "../process.ts";
import { detectDefaultBranch } from "./discovery.ts";
import { realGitProcessRunner } from "./process.ts";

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
 * Whether a repo is bare and which branch its HEAD is on, in one call. `head`
 * is null when HEAD is detached or its branch has no commits.
 */
async function repoHead(repoPath: string): Promise<{ isBare: boolean | null; head: string | null }> {
  const { stdout } = await realGitProcessRunner.run(
    ["rev-parse", "--is-bare-repository", "--symbolic-full-name", "HEAD"],
    {
      cwd: repoPath,
      nothrow: true,
      // HEAD's branch has no commits.
      expected: exitSaying(128, /unknown revision/),
    }
  );
  const [bare, head] = stdout.split("\n");
  return {
    isBare: bare === "true" ? true : bare === "false" ? false : null,
    head: head?.startsWith("refs/heads/") ? head.slice("refs/heads/".length) : null,
  };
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
export async function refExists(repoPath: string, ref: string): Promise<boolean> {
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
export async function isAncestor(repoPath: string, ancestor: string, descendant: string): Promise<boolean> {
  const { exitCode } = await realGitProcessRunner.run(["merge-base", "--is-ancestor", ancestor, descendant], {
    cwd: repoPath,
    nothrow: true,
    expected: exits(1),
  });
  return exitCode === 0;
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
 * Get current branch name
 */
export async function gitCurrentBranch(cwd: string): Promise<string> {
  const { stdout } = await realGitProcessRunner.run(["rev-parse", "--abbrev-ref", "HEAD"], { cwd });
  const name = stdout.trim();
  // Git says `heads/main` when a tag is also called `main` (and `refs/heads/main` when
  // one is called `heads/main` too); read the exact ref then.
  if (!/^(refs\/)?heads\//.test(name)) return name;
  const { stdout: ref } = await realGitProcessRunner.run(["symbolic-ref", "HEAD"], { cwd });
  return ref.trim().replace(/^refs\/heads\//, "");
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

/** Whether the repo has a local branch named `branch` (remote-tracking ones don't count) */
export async function gitHasLocalBranch(bareRepoPath: string, branch: string): Promise<boolean> {
  const { exitCode } = await realGitProcessRunner.run(
    ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`],
    { cwd: bareRepoPath, nothrow: true, expected: exits(1) }
  );
  return exitCode === 0;
}
