import { resolve } from "path";
import { fsExists } from "./fs.ts";
import { type GitProcessRunner, realGitProcessRunner } from "./git-process.ts";
import { exits } from "./process.ts";

/**
 * Moving uncommitted work between two worktrees of one repo, for `jade fork`.
 *
 * The work travels as a stash entry: `git stash push --include-untracked` in
 * the source takes staged, unstaged and untracked (not ignored) changes and
 * leaves the source clean; `git stash apply --index` puts them back in the
 * destination, staged as staged. Both worktrees share the repo's refs, so the
 * entry is visible from either side and needs no copying. Until it is dropped,
 * the entry in `git stash list` is the way back.
 *
 * git leaves ignored files and nested repos (untracked directories with their
 * own `.git`) where they are.
 *
 * The checkouts may be the user's own clones, so every call goes through the
 * `untrusted` runner (no hooks, no fsmonitor).
 */

/** Where a checkout stands before a fork */
export interface CheckoutState {
  /** The commit HEAD points at; null when the branch has no commits yet (a fresh `git init`) */
  head: string | null;
  /** The checked-out branch; null on a detached HEAD */
  branch: string | null;
  /** A merge, rebase, cherry-pick, revert or bisect in progress, by name; null when none */
  operation: string | null;
  /** Staged, unstaged or untracked (not ignored) changes */
  dirty: boolean;
}

/** Injectable so core can be tested without git */
export interface MoveWorkBackend {
  inspect(checkout: string): Promise<CheckoutState>;
  /**
   * Stash everything uncommitted in `checkout` (untracked files included) under
   * `message`, leaving it clean. Returns the stash commit, or null when there
   * was nothing to stash. (With only a nested repo, git still makes an empty
   * entry; applying it changes nothing.)
   */
  stashAll(checkout: string, message: string): Promise<string | null>;
  /** Apply a stash commit in `checkout`, keeping staged changes staged */
  applyStash(checkout: string, stash: string): Promise<void>;
  /** Drop the stash list entry for `stash`; false when it's no longer in the list */
  dropStash(checkout: string, stash: string): Promise<boolean>;
  /** Paths `git status` still reports in `checkout` (what a stash left behind) */
  leftovers(checkout: string): Promise<string[]>;
}

/** Marker files under the git dir, and the operation each one means */
const OPERATIONS: [string, string][] = [
  ["MERGE_HEAD", "a merge"],
  ["rebase-merge", "a rebase"],
  ["rebase-apply", "a rebase or am"],
  ["CHERRY_PICK_HEAD", "a cherry-pick"],
  ["REVERT_HEAD", "a revert"],
  ["BISECT_LOG", "a bisect"],
];

function createMoveWorkBackend(runner: GitProcessRunner = realGitProcessRunner): MoveWorkBackend {
  const run = (cwd: string, args: string[]) => runner.run(args, { cwd, untrusted: true });
  /** A question git answers "no" to with exit 1 */
  const ask = (cwd: string, args: string[]) =>
    runner.run(args, { cwd, untrusted: true, nothrow: true, expected: exits(1) });

  const stashTip = async (checkout: string) => {
    const r = await ask(checkout, ["rev-parse", "-q", "--verify", "refs/stash"]);
    return r.exitCode === 0 ? r.stdout.trim() : null;
  };

  return {
    async inspect(checkout) {
      const rev = await ask(checkout, ["rev-parse", "-q", "--verify", "HEAD^{commit}"]);
      const head = rev.exitCode === 0 ? rev.stdout.trim() : null;
      const sym = await ask(checkout, ["symbolic-ref", "-q", "--short", "HEAD"]);
      const branch = sym.exitCode === 0 ? sym.stdout.trim() || null : null;

      let operation: string | null = null;
      for (const [marker, name] of OPERATIONS) {
        // --git-path resolves per worktree (a linked worktree's own git dir)
        const rel = (await run(checkout, ["rev-parse", "--git-path", marker])).stdout.trim();
        if (await fsExists(resolve(checkout, rel))) {
          operation = name;
          break;
        }
      }

      const status = (await run(checkout, ["status", "--porcelain", "-z"])).stdout;
      return { head, branch, operation, dirty: status.length > 0 };
    },

    async stashAll(checkout, message) {
      const before = await stashTip(checkout);
      await run(checkout, ["stash", "push", "--quiet", "--include-untracked", "--message", message]);
      const after = await stashTip(checkout);
      return after && after !== before ? after : null;
    },

    async applyStash(checkout, stash) {
      await run(checkout, ["stash", "apply", "--quiet", "--index", stash]);
    },

    async dropStash(checkout, stash) {
      const list = (await run(checkout, ["stash", "list", "--format=%H"])).stdout.split("\n").map((l) => l.trim());
      const index = list.indexOf(stash);
      if (index < 0) return false;
      await run(checkout, ["stash", "drop", "--quiet", `stash@{${index}}`]);
      return true;
    },

    async leftovers(checkout) {
      const out = (await run(checkout, ["status", "--porcelain", "-z"])).stdout;
      // Each entry is "XY path"; a rename adds the old path as its own entry, which we skip.
      const entries = out.split("\0").filter(Boolean);
      const paths: string[] = [];
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i]!;
        paths.push(entry.slice(3));
        if (entry[0] === "R" || entry[0] === "C") i++;
      }
      return paths;
    },
  };
}

export const realMoveWorkBackend: MoveWorkBackend = createMoveWorkBackend();
