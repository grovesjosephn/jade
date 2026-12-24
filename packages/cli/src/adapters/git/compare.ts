import { exitSaying, exits } from "../process.ts";
import { realGitProcessRunner } from "./process.ts";
import { refExists } from "./refs.ts";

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
    // Full names: `:short` prints "heads/x" when a tag is also called x
    ["for-each-ref", "--format=%(refname)", "refs/heads"],
    { cwd: bareRepoPath }
  );
  const unpushed: string[] = [];
  for (const ref of stdout.split("\n").map((l) => l.trim()).filter(Boolean)) {
    const { stdout: ahead } = await realGitProcessRunner.run(
      ["rev-list", "--max-count=1", ref, "--not", "--remotes"],
      { cwd: bareRepoPath }
    );
    if (ahead.trim()) unpushed.push(ref.replace(/^refs\/heads\//, ""));
  }
  return unpushed;
}
