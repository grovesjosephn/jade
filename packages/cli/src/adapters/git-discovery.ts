import { realpath } from "fs/promises";
import { resolve } from "path";
import { fsExists } from "./fs.ts";
import { type GitProcessRunner, realGitProcessRunner } from "./git-process.ts";
import { type ExpectedExit, exitSaying, exits } from "./process.ts";

/**
 * Read-only git calls for finding out where jade is: what kind of repo a
 * directory is, what worktrees a repo has, and a clone's default branch.
 *
 * These run in repos jade didn't create (the user's own clones), so every
 * call goes through the `untrusted` runner: the repo's config can't name a
 * program for git to run, and git takes no optional locks in it.
 */

/** What a directory is, as far as git is concerned */
export type RepoLocation =
  /** Inside the main checkout of an ordinary (non-bare) repo */
  | { kind: "clone"; root: string; gitDir: string }
  /**
   * Inside a linked worktree. `home` is the repo that owns it: the main
   * checkout's root, or the bare repo itself when `homeIsBare`.
   */
  | { kind: "worktree"; root: string; gitDir: string; commonDir: string; home: string; homeIsBare: boolean }
  /** Inside a submodule's checkout */
  | { kind: "submodule"; root: string; gitDir: string; superproject: string }
  /** Inside a bare repo (`path` is the repo itself) */
  | { kind: "bare"; path: string }
  /** Not in a repo (or inside a `.git` directory, which has no work tree) */
  | { kind: "none" };

/** One entry of `git worktree list`, the bare entry left out */
export interface ListedWorktree {
  path: string;
  /** Commit HEAD points at */
  head: string;
  /** Checked-out branch, or null on a detached HEAD */
  branch: string | null;
  /** The repo's main checkout (git always lists it first) */
  isMain: boolean;
  /** Registered with git, but its directory is gone */
  prunable: boolean;
}

/** Injectable so core can be tested with fakes (see test/mock-git-discovery.ts) */
export interface GitDiscoveryBackend {
  classify(path: string): Promise<RepoLocation>;
  /** Every worktree of the repo at `repoPath`, detached ones included, the bare entry excluded */
  listWorktrees(repoPath: string): Promise<ListedWorktree[]>;
  /** A clone's default branch: origin/HEAD, else main, else master (local or on origin); null if none fits */
  defaultBranch(repoRoot: string): Promise<string | null>;
  /** Whether the repo has any commit at all (a branch, remote branch or tag); false right after `git init` */
  hasCommits(repoRoot: string): Promise<boolean>;
  /** The path with symlinks resolved, as git reports paths; the path itself when that fails */
  canonical(path: string): Promise<string>;
  /** Whether the work tree at `path` has staged, unstaged or untracked changes; false when git can't tell */
  isDirty(path: string): Promise<boolean>;
}

/**
 * No repo here or above. The parenthesis matters: a worktree whose repo is gone
 * also says "not a git repository", followed by a path, and that is a fault.
 * A bare repo or a `.git` directory has no work tree to name, which is an answer too.
 */
const outsideRepo = exitSaying(128, /not a git repository \(or any|must be run in a work tree/);

async function output(
  runner: GitProcessRunner,
  cwd: string,
  args: string[],
  expected?: ExpectedExit
): Promise<string | null> {
  const r = await runner.run(args, { cwd, nothrow: true, untrusted: true, expected });
  return r.exitCode === 0 ? r.stdout : null;
}

/**
 * Parse `git worktree list --porcelain`. Unlike adapters/git.ts's parser,
 * detached worktrees are kept (branch null). The first entry is the main
 * checkout, unless it's `bare`, in which case it's left out and no entry is
 * the main one.
 */
export function parseWorktreeList(text: string): ListedWorktree[] {
  const worktrees: ListedWorktree[] = [];
  const blocks = text.split(/\n\s*\n/);
  let first = true;
  for (const block of blocks) {
    const lines = block.split("\n").filter(Boolean);
    const pathLine = lines.find((l) => l.startsWith("worktree "));
    if (!pathLine) continue;
    const isFirst = first;
    first = false;
    if (lines.includes("bare")) continue;
    const head = lines.find((l) => l.startsWith("HEAD "))?.slice("HEAD ".length) ?? "";
    const branchLine = lines.find((l) => l.startsWith("branch "));
    worktrees.push({
      path: pathLine.slice("worktree ".length),
      head,
      branch: branchLine ? branchLine.slice("branch ".length).replace(/^refs\/heads\//, "") : null,
      isMain: isFirst,
      prunable: lines.some((l) => l === "prunable" || l.startsWith("prunable ")),
    });
  }
  return worktrees;
}

/** The first `worktree list` entry: the main checkout, or the bare repo */
async function mainEntry(
  runner: GitProcessRunner,
  repoPath: string
): Promise<{ path: string; bare: boolean } | null> {
  const text = await output(runner, repoPath, ["worktree", "list", "--porcelain"]);
  if (text === null) return null;
  const block = text.split(/\n\s*\n/)[0] ?? "";
  const lines = block.split("\n");
  const pathLine = lines.find((l) => l.startsWith("worktree "));
  if (!pathLine) return null;
  return { path: pathLine.slice("worktree ".length), bare: lines.includes("bare") };
}

/**
 * What kind of repo `path` is in. Shared with `jade import`, which refuses
 * everything but a clone.
 */
export async function classifyRepo(
  path: string,
  runner: GitProcessRunner = realGitProcessRunner
): Promise<RepoLocation> {
  if (!(await fsExists(path))) return { kind: "none" };

  // rev-parse prints answers until the first one it can't give: without a work
  // tree that's --show-toplevel, so what comes before it is there either way.
  const { stdout, exitCode } = await runner.run(
    [
      "rev-parse",
      "--is-bare-repository",
      "--is-inside-work-tree",
      "--absolute-git-dir",
      "--show-toplevel",
      "--path-format=absolute",
      "--git-common-dir",
      "--show-superproject-working-tree",
    ],
    { cwd: path, nothrow: true, untrusted: true, expected: outsideRepo }
  );
  const [isBare, inWorkTree, gitDir, root, commonDir, superproject] = stdout.trim().split("\n");
  if (isBare === "true") return { kind: "bare", path: gitDir || resolve(path) };
  if (inWorkTree !== "true" || exitCode !== 0) return { kind: "none" };
  if (!root || !gitDir || !commonDir) return { kind: "none" };

  if (superproject) return { kind: "submodule", root, gitDir, superproject };
  if (resolve(gitDir) !== resolve(commonDir)) {
    const main = await mainEntry(runner, root);
    return {
      kind: "worktree",
      root,
      gitDir,
      commonDir,
      home: main?.path ?? commonDir,
      homeIsBare: main?.bare ?? false,
    };
  }
  return { kind: "clone", root, gitDir };
}

/**
 * The default branch of a clone, where HEAD is whatever the user has checked
 * out: origin/HEAD, else `main`, else `master` (local or on origin). null
 * when none of them exists. Shared with `jade import`.
 */
export async function detectDefaultBranch(
  repoRoot: string,
  runner: GitProcessRunner = realGitProcessRunner
): Promise<string | null> {
  const originHead = (
    await output(runner, repoRoot, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], exits(1))
  )?.trim();
  if (originHead?.startsWith("origin/") && originHead.length > "origin/".length) {
    return originHead.slice("origin/".length);
  }
  const exists = async (ref: string) =>
    (await runner.run(["show-ref", "--verify", "--quiet", ref], {
      cwd: repoRoot,
      nothrow: true,
      untrusted: true,
      expected: exits(1),
    }))
      .exitCode === 0;
  for (const candidate of ["main", "master"]) {
    if ((await exists(`refs/heads/${candidate}`)) || (await exists(`refs/remotes/origin/${candidate}`))) {
      return candidate;
    }
  }
  return null;
}

export function createGitDiscovery(runner: GitProcessRunner = realGitProcessRunner): GitDiscoveryBackend {
  return {
    classify: (path) => classifyRepo(path, runner),
    async listWorktrees(repoPath) {
      const text = await output(runner, repoPath, ["worktree", "list", "--porcelain"]);
      return text === null ? [] : parseWorktreeList(text);
    },
    defaultBranch: (repoRoot) => detectDefaultBranch(repoRoot, runner),
    async hasCommits(repoRoot) {
      const text = await output(runner, repoRoot, ["for-each-ref", "--count=1", "--format=%(refname)", "refs/heads", "refs/remotes", "refs/tags"]);
      // When git can't tell, say yes: the start-point checks that follow still catch it.
      return text === null || text.trim().length > 0;
    },
    async canonical(path) {
      try {
        return await realpath(path);
      } catch {
        return resolve(path);
      }
    },
    async isDirty(path) {
      const text = await output(runner, path, ["status", "--porcelain"]);
      return text !== null && text.trim().length > 0;
    },
  };
}

export const realGitDiscoveryBackend: GitDiscoveryBackend = createGitDiscovery();
