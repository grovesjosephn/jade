import { realpath } from "fs/promises";
import { dirname, resolve } from "path";
import type { FileSystemBackend } from "./fs-backend.ts";
import { realGitProcessRunner, type GitProcessRunner } from "./git-process.ts";

/**
 * One entry of `git worktree list --porcelain`, with nothing dropped. The
 * parser in git.ts keeps only worktrees on a branch, which is right for the
 * add/remove paths but hides detached ones, and a detached worktree somebody
 * made by hand is exactly what `jade list` has to show.
 */
export interface RawWorktree {
  path: string;
  /** Full commit hash; absent for a bare entry */
  head?: string;
  /** Short branch name (refs/heads/ stripped); absent when detached or bare */
  branch?: string;
  detached: boolean;
  /** The bare repository itself, which git lists as the first entry */
  bare: boolean;
  locked: boolean;
  /** The directory is gone; `git worktree prune` would drop it */
  prunable: boolean;
}

/** Parse `git worktree list --porcelain`: blocks of `key value` lines separated by blank lines */
export function parseWorktreePorcelain(output: string): RawWorktree[] {
  const entries: RawWorktree[] = [];
  let current: RawWorktree | null = null;

  const flush = () => {
    if (current) entries.push(current);
    current = null;
  };

  for (const line of output.split("\n")) {
    if (line === "") {
      flush();
      continue;
    }
    if (line.startsWith("worktree ")) {
      flush();
      current = { path: line.slice("worktree ".length), detached: false, bare: false, locked: false, prunable: false };
      continue;
    }
    if (!current) continue;
    if (line.startsWith("HEAD ")) current.head = line.slice("HEAD ".length);
    else if (line.startsWith("branch ")) current.branch = line.slice("branch ".length).replace(/^refs\/heads\//, "");
    else if (line === "detached") current.detached = true;
    else if (line === "bare") current.bare = true;
    else if (line === "locked" || line.startsWith("locked ")) current.locked = true;
    else if (line === "prunable" || line.startsWith("prunable ")) current.prunable = true;
  }
  flush();

  return entries;
}

/**
 * Whether the checkout at `path` is a worktree of this bare repo, by where its
 * `.git` file points (`<bare>/worktrees/<id>`). A separate clone has a `.git`
 * directory and refs of its own. False when it can't tell.
 */
export async function isWorktreeOf(bareRepoPath: string, path: string, fs: FileSystemBackend): Promise<boolean> {
  try {
    const gitDir = (await fs.readFile(resolve(path, ".git")))?.match(/^gitdir: (.+)/)?.[1];
    if (!gitDir) return false;
    const owner = dirname(dirname(resolve(path, gitDir)));
    return owner === bareRepoPath || (await realpath(owner)) === (await realpath(bareRepoPath));
  } catch {
    return false;
  }
}

/** Every worktree of a bare repo, as git reports them; an unreadable repo gives none */
export type WorktreeLister = (bareRepoPath: string) => Promise<RawWorktree[]>;

function makeWorktreeLister(runner: GitProcessRunner = realGitProcessRunner): WorktreeLister {
  return async (bareRepoPath) => {
    const { stdout, exitCode } = await runner.run(["worktree", "list", "--porcelain"], {
      cwd: bareRepoPath,
      nothrow: true,
    });
    return exitCode === 0 ? parseWorktreePorcelain(stdout) : [];
  };
}

export const realWorktreeLister: WorktreeLister = makeWorktreeLister();
