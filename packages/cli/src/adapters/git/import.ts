import { existsSync } from "fs";
import { cp, mkdir } from "fs/promises";
import { dirname, isAbsolute, resolve } from "path";
import { fsExists, fsRemove } from "../fs.ts";
import { type ExpectedExit, exits } from "../process.ts";
import { classifyRepo, detectDefaultBranch } from "./discovery.ts";
import { realGitProcessRunner } from "./process.ts";

/**
 * Git operations behind `jade import`: turning an ordinary clone (a directory
 * with a `.git/` folder) into a jade bare repo plus worktrees. Every operation
 * on the source repo is read-only: refs and objects are copied out of it, and
 * nothing in it is changed.
 */

/** What `jade import` needs to know about the repo it's pointed at */
export interface ImportSource {
  /** Top of the source working tree */
  root: string;
  /** Checked-out branch, or null on a detached HEAD */
  branch: string | null;
  /** Commit HEAD points at */
  head: string;
  /** Every remote, origin included; empty when the source has none */
  remotes: SourceRemote[];
  /** Best guess at the default branch: origin/HEAD, then main/master; null if none fits */
  defaultBranch: string | null;
  /** Whether the work tree has staged, unstaged or untracked (not ignored) changes */
  dirty: boolean;
  /** Set when the source can't be imported, with the reason */
  problem: string | null;
  /** The source has submodules; their checkouts aren't carried over */
  hasSubmodules: boolean;
  /** Entries in the source's stash list; stashes aren't carried over */
  stashCount: number;
  /** Other worktrees of the source repo; their uncommitted work isn't carried over */
  linkedWorktrees: string[];
}

/** One of the source's remotes, as `jade import` recreates it */
export interface SourceRemote {
  name: string;
  /** Fetch URL; a relative local path is made absolute against the source */
  url: string;
  /** Push URL when it differs from the fetch URL */
  pushUrl: string | null;
  /** Branch `refs/remotes/<name>/HEAD` points at, if set */
  head: string | null;
}

/** The source's origin remote, which decides whether the app is published */
export function originOf(source: Pick<ImportSource, "remotes">): SourceRemote | null {
  return source.remotes.find((r) => r.name === "origin") ?? null;
}

/**
 * A remote URL as the bare repo should see it. Local paths are relative to
 * the source's work tree; the bare repo lives elsewhere, so make them absolute.
 * URLs with a scheme and scp-style `host:path` are left alone, and so is a
 * relative URL that names nothing on disk: a placeholder such as `no_push`
 * (set as a push URL to block pushes) must stay a placeholder.
 */
function absoluteRemoteUrl(sourceRoot: string, url: string): string {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) return url;
  const colon = url.indexOf(":");
  const slash = url.indexOf("/");
  if (colon > 0 && (slash === -1 || colon < slash)) return url;
  if (isAbsolute(url) || url.startsWith("~")) return url;
  const local = resolve(sourceRoot, url);
  return existsSync(local) ? local : url;
}

export async function listRemotes(root: string): Promise<SourceRemote[]> {
  const names = ((await out(root, ["remote"])) ?? "").split("\n").filter(Boolean);
  const remotes: SourceRemote[] = [];
  for (const name of names) {
    const fetchUrl = await out(root, ["remote", "get-url", name]);
    if (!fetchUrl) continue;
    const url = absoluteRemoteUrl(root, fetchUrl);
    const push = await out(root, ["remote", "get-url", "--push", name]);
    const pushUrl = push ? absoluteRemoteUrl(root, push) : null;
    const headRef = await out(root, ["symbolic-ref", "--quiet", "--short", `refs/remotes/${name}/HEAD`], no);
    remotes.push({
      name,
      url,
      pushUrl: pushUrl && pushUrl !== url ? pushUrl : null,
      head: headRef?.startsWith(`${name}/`) ? headRef.slice(name.length + 1) : null,
    });
  }
  return remotes;
}

// Everything here reads a repo jade didn't create (the import source), so every call runs untrusted:
// the repo's own config can't name a program for git to run, and git won't write to it.
export const run = (cwd: string, args: string[], expected?: ExpectedExit) =>
  realGitProcessRunner.run(args, { cwd, nothrow: true, untrusted: true, expected });
/** Exit 1 as an answer: no such ref, object or setting */
export const no = exits(1);
export const out = async (cwd: string, args: string[], expected?: ExpectedExit) => {
  const r = await run(cwd, args, expected);
  return r.exitCode === 0 ? r.stdout.trim() : null;
};

async function refExists(repo: string, ref: string): Promise<boolean> {
  return (await run(repo, ["show-ref", "--verify", "--quiet", ref], no)).exitCode === 0;
}

/**
 * Inspect the repo at `path` (or the repo containing it). Returns null when
 * `path` isn't inside a git work tree at all.
 */
export async function gitInspectImportSource(path: string): Promise<ImportSource | null> {
  const location = await classifyRepo(path);
  if (location.kind === "bare") {
    return blankSource(path, "it's a bare repository; point jade import at a working copy");
  }
  if (location.kind === "none") return null;
  const { root, gitDir } = location;

  const head = await out(root, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], no);

  let problem: string | null = null;
  if (location.kind === "submodule") problem = `it's a submodule of ${location.superproject}`;
  else if (location.kind === "worktree") {
    problem = `it's a linked worktree of ${dirname(location.commonDir)}; import the main checkout instead`;
  } else if (!head) problem = "it has no commits yet";
  else {
    for (const [file, what] of [
      ["MERGE_HEAD", "a merge"],
      ["rebase-merge", "a rebase"],
      ["rebase-apply", "a rebase or am"],
      ["CHERRY_PICK_HEAD", "a cherry-pick"],
      ["REVERT_HEAD", "a revert"],
      ["BISECT_LOG", "a bisect"],
    ] as const) {
      if (await fsExists(resolve(gitDir, file))) {
        problem = `${what} is in progress; finish or abort it first`;
        break;
      }
    }
  }

  const branch = await out(root, ["symbolic-ref", "--quiet", "--short", "HEAD"], no);
  const remotes = await listRemotes(root);
  const status = (await out(root, ["status", "--porcelain"])) ?? "";

  const defaultBranch = await detectDefaultBranch(root);

  const stashList = (await out(root, ["stash", "list"])) ?? "";
  const worktreeList = (await out(root, ["worktree", "list", "--porcelain"])) ?? "";
  const linkedWorktrees = worktreeList
    .split("\n")
    .filter((l) => l.startsWith("worktree "))
    .map((l) => l.slice("worktree ".length))
    .filter((p) => resolve(p) !== resolve(root));

  return {
    root,
    branch,
    head: head ?? "",
    remotes,
    defaultBranch,
    dirty: status.length > 0,
    problem,
    hasSubmodules: await fsExists(resolve(root, ".gitmodules")),
    stashCount: stashList ? stashList.split("\n").length : 0,
    linkedWorktrees,
  };
}

function blankSource(root: string, problem: string): ImportSource {
  return {
    root,
    branch: null,
    head: "",
    remotes: [],
    defaultBranch: null,
    dirty: false,
    problem,
    hasSubmodules: false,
    stashCount: 0,
    linkedWorktrees: [],
  };
}

/**
 * Whether `branch` exists in the source, locally or as origin/<branch>.
 */
export async function gitSourceHasBranch(sourceRoot: string, branch: string): Promise<boolean> {
  return (
    (await refExists(sourceRoot, `refs/heads/${branch}`)) ||
    (await refExists(sourceRoot, `refs/remotes/origin/${branch}`))
  );
}

/**
 * Build a bare repo from a source clone: every local branch, tag and
 * remote-tracking ref, with HEAD on `defaultBranch` and each of `remotes`
 * recreated with the source's URLs and `<remote>/HEAD`. Nothing goes over
 * the network.
 *
 * Not `git clone --bare <source>`: that would point origin at the source
 * directory, drop refs/remotes/origin/*, and set HEAD to whatever branch the
 * source happens to have checked out.
 *
 * All-or-nothing: on failure the bare repo is removed again.
 */
export async function gitImportBare(
  sourceRoot: string,
  bareRepoPath: string,
  defaultBranch: string,
  remotes: SourceRemote[]
): Promise<void> {
  const git = (args: string[]) => realGitProcessRunner.run(args, { cwd: bareRepoPath });
  try {
    await realGitProcessRunner.run(["init", "--quiet", "--bare", "-b", defaultBranch, bareRepoPath]);
    await git([
      "fetch",
      "--quiet",
      "--no-tags",
      sourceRoot,
      "+refs/heads/*:refs/heads/*",
      "+refs/tags/*:refs/tags/*",
      ...remotes.flatMap((r) => [
        `+refs/remotes/${r.name}/*:refs/remotes/${r.name}/*`,
        // <remote>/HEAD is a symref; fetched, it would turn into a plain ref.
        `^refs/remotes/${r.name}/HEAD`,
      ]),
    ]);
    for (const r of remotes) {
      // `remote add` writes the default fetch refspec, the one gitCloneBare
      // sets for origin, so `jade update` and plain `git fetch` work.
      await git(["remote", "add", r.name, r.url]);
      if (r.pushUrl) await git(["remote", "set-url", "--push", r.name, r.pushUrl]);
      const head = r.head ?? (r.name === "origin" ? defaultBranch : null);
      if (head && (await refExists(bareRepoPath, `refs/remotes/${r.name}/${head}`))) {
        await git(["symbolic-ref", `refs/remotes/${r.name}/HEAD`, `refs/remotes/${r.name}/${head}`]);
      }
    }
  } catch (error) {
    await fsRemove(bareRepoPath);
    throw error;
  }
}

/** What carrying uncommitted work into a worktree moved */
export interface CarriedWork {
  /** Staged and unstaged changes to tracked files were applied */
  tracked: boolean;
  /** Untracked (not ignored) files copied, relative to the work tree root */
  untracked: string[];
  /** Untracked directories left behind: nested repos, which git lists as `dir/` */
  skipped: string[];
}

/**
 * Copy the source's uncommitted work into `worktreePath`, which must be a
 * worktree of `bareRepoPath` checked out at the source's HEAD commit.
 *
 * Tracked changes travel as a stash commit (`git stash create` writes the
 * commit without touching the source's stash list or work tree). It's pushed
 * into the bare repo under a temporary ref, applied with --index so staged
 * stays staged and unstaged stays unstaged, and the ref is deleted again.
 * Untracked files are copied as they are. Ignored files are not carried.
 */
export async function gitCarryWork(
  sourceRoot: string,
  bareRepoPath: string,
  worktreePath: string
): Promise<CarriedWork> {
  const result: CarriedWork = { tracked: false, untracked: [], skipped: [] };

  const { stdout: stashOut } = await realGitProcessRunner.run(["stash", "create"], {
    cwd: sourceRoot,
    untrusted: true,
  });
  const stash = stashOut.trim();
  if (stash) {
    const tempRef = "refs/jade-import/stash";
    await realGitProcessRunner.run(["push", "--quiet", "--no-verify", bareRepoPath, `${stash}:${tempRef}`], {
      cwd: sourceRoot,
      untrusted: true,
    });
    try {
      await realGitProcessRunner.run(["stash", "apply", "--quiet", "--index", stash], { cwd: worktreePath });
    } finally {
      await realGitProcessRunner.run(["update-ref", "-d", tempRef], { cwd: bareRepoPath, nothrow: true });
    }
    result.tracked = true;
  }

  const { stdout: others } = await realGitProcessRunner.run(
    ["ls-files", "--others", "--exclude-standard", "-z"],
    { cwd: sourceRoot, untrusted: true }
  );
  for (const rel of others.split("\0").filter(Boolean)) {
    if (isAbsolute(rel) || rel.split("/").includes("..")) continue;
    if (rel.endsWith("/")) {
      result.skipped.push(rel);
      continue;
    }
    const dest = resolve(worktreePath, rel);
    await mkdir(dirname(dest), { recursive: true });
    await cp(resolve(sourceRoot, rel), dest, { verbatimSymlinks: true, preserveTimestamps: true });
    result.untracked.push(rel);
  }

  return result;
}
