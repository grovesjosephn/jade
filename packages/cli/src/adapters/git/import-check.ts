import { lstat, readdir } from "fs/promises";
import { resolve } from "path";
import { redactUrls } from "../../core/redact.ts";
import { fsExists } from "../fs.ts";
import { listRemotes, no, out, run } from "./import.ts";

/** An ignored top-level entry in the source, with its size on disk */
interface IgnoredEntry {
  path: string;
  /** Size in KiB (apparent size, symlinks not followed), or null when it couldn't be measured */
  kib: number | null;
}

/**
 * What exists in the source clone but not in its import. `jade import --check`
 * turns this into blockers (data the import doesn't have) and notes (things
 * jade never copies, to look over before deleting the source).
 */
export interface ImportCheck {
  /** Source refs (and a detached HEAD) not reachable from any ref or worktree in the bare repo */
  missingRefs: string[];
  /** Entries in the source's stash list */
  stashCount: number;
  /** Other worktrees of the source repo; deleting the source breaks them */
  linkedWorktrees: string[];
  /** Untracked nested git repositories, which the import never copies */
  nestedRepos: string[];
  /** Submodule checkouts with uncommitted changes or commits on no remote */
  submodules: string[];
  /** Changed or untracked files whose content isn't in the bare repo or any of its worktrees */
  unsavedFiles: string[];
  /** Remotes the bare repo lacks or points somewhere else */
  remotes: string[];
  /** Ignored top-level entries (node_modules, build output, local files) */
  ignored: IgnoredEntry[];
  /** Hooks in the source's hooks folder (samples excluded) */
  hooks: string[];
  /** Per-repo config keys beyond what git and jade manage (user.*, lfs.*, aliases, ...) */
  config: string[];
  /**
   * Checks that couldn't be completed because a git command failed. The check
   * can't say the source is safe to delete, so each one blocks removal.
   */
  inconclusive: string[];
}

/** Config sections git or jade set up themselves, so not worth reporting */
const MANAGED_CONFIG = /^(core|remote|branch|submodule|extensions|worktree|gc|maintenance|index|init)\./;

async function hasObject(repo: string, sha: string): Promise<boolean> {
  return (await run(repo, ["cat-file", "-e", sha], no)).exitCode === 0;
}

/**
 * Whether `sha` is reachable from a ref or a worktree HEAD in `repo`. An
 * object that's merely present can be one gc away from deletion (a branch
 * deleted in the import after it was made).
 */
async function isReachable(repo: string, sha: string): Promise<boolean> {
  if (!(await hasObject(repo, sha))) return false;
  const commit = await out(repo, ["rev-parse", "--verify", "--quiet", `${sha}^{commit}`], no);
  if (!commit) return true; // a tag of a tree or blob: presence is all we can check
  // --all includes every worktree's HEAD unless --single-worktree is given.
  return (await out(repo, ["rev-list", "-n", "1", commit, "--not", "--all"])) === "";
}

/** Total size of a file or folder in bytes, without following symlinks; null if unreadable */
async function sizeOnDisk(path: string): Promise<number | null> {
  try {
    const st = await lstat(path);
    if (!st.isDirectory()) return st.size;
    let total = 0;
    for (const entry of await readdir(path, { withFileTypes: true })) {
      total += (await sizeOnDisk(resolve(path, entry.name))) ?? 0;
    }
    return total;
  } catch {
    return null;
  }
}

/** Split `-z` output into entries */
const zsplit = (s: string | null) => (s ?? "").split("\0").filter(Boolean);

/**
 * Compare a source clone with the bare repo it was imported into. Read-only
 * on both sides.
 */
export async function gitCheckImport(sourceRoot: string, bareRepoPath: string): Promise<ImportCheck> {
  const check: ImportCheck = {
    missingRefs: [],
    stashCount: 0,
    linkedWorktrees: [],
    nestedRepos: [],
    submodules: [],
    unsavedFiles: [],
    remotes: [],
    ignored: [],
    hooks: [],
    config: [],
    inconclusive: [],
  };

  // Ask git for something the verdict depends on. A failed command must not read as "nothing
  // found" (that would let a broken source be deleted), so it is recorded and blocks removal.
  // Output is returned untrimmed: NUL-delimited names can start with whitespace.
  const ask = async (cwd: string, args: string[], what: string): Promise<string> => {
    const r = await run(cwd, args);
    if (r.exitCode === 0) return r.stdout;
    if (!check.inconclusive.includes(what)) check.inconclusive.push(what);
    return "";
  };

  // Refs: every branch, tag and remote-tracking ref, by object (an annotated
  // tag is its own object), plus a detached HEAD's commit.
  const refs = (await ask(sourceRoot, ["for-each-ref", "--format=%(objectname) %(refname)"], "the source's refs"))
    .split("\n")
    .filter(Boolean);
  for (const line of refs) {
    const [sha, ref] = [line.slice(0, line.indexOf(" ")), line.slice(line.indexOf(" ") + 1)];
    if (ref === "refs/stash") continue;
    if (!(await isReachable(bareRepoPath, sha))) check.missingRefs.push(ref.replace(/^refs\/(heads|tags|remotes)\//, ""));
  }
  const detached = !(await out(sourceRoot, ["symbolic-ref", "--quiet", "HEAD"], no));
  const head = await out(sourceRoot, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], no);
  if (detached && head && !(await isReachable(bareRepoPath, head))) check.missingRefs.push(`HEAD (detached at ${head.slice(0, 7)})`);

  const stash = (await ask(sourceRoot, ["stash", "list"], "the source's stash list")).trim();
  check.stashCount = stash ? stash.split("\n").length : 0;

  check.linkedWorktrees = (await ask(sourceRoot, ["worktree", "list", "--porcelain"], "the source's worktree list"))
    .split("\n")
    .filter((l) => l.startsWith("worktree "))
    .map((l) => l.slice("worktree ".length))
    .filter((p) => resolve(p) !== resolve(sourceRoot));

  // Uncommitted content: staged blobs, working-tree files that differ from
  // HEAD, and untracked files. Each must exist in the bare repo (carried work
  // or a later commit) or match the same path in one of its worktrees.
  const worktrees = (await ask(bareRepoPath, ["worktree", "list", "--porcelain"], "the import's worktree list"))
    .split("\n")
    .filter((l) => l.startsWith("worktree "))
    .map((l) => l.slice("worktree ".length))
    .filter((p) => resolve(p) !== resolve(bareRepoPath));
  // Without --directory, git still lists a nested repo as `dir/`.
  const untracked = zsplit(
    await ask(sourceRoot, ["ls-files", "--others", "--exclude-standard", "-z"], "the source's untracked files")
  );
  check.nestedRepos = untracked.filter((p) => p.endsWith("/"));
  // No HEAD (an unborn branch) has nothing to diff against.
  const changed = head ? zsplit(await ask(sourceRoot, ["diff", "--name-only", "-z", "HEAD"], "the source's changed files")) : [];
  const staged = zsplit(await ask(sourceRoot, ["diff", "--cached", "--name-only", "-z"], "the source's staged files"));
  const candidates = new Set([...changed, ...untracked.filter((p) => !p.endsWith("/"))]);
  for (const rel of candidates) {
    if (!(await fsExists(resolve(sourceRoot, rel)))) continue; // a deletion loses nothing
    // A changed submodule shows up as a directory; its own work is checked below.
    if ((await lstat(resolve(sourceRoot, rel))).isDirectory()) continue;
    const sha = (await ask(sourceRoot, ["hash-object", "--", rel], `a hash of ${rel}`)).trim();
    if (!sha || (await hasObject(bareRepoPath, sha))) continue;
    let found = false;
    for (const wt of worktrees) {
      if ((await fsExists(resolve(wt, rel))) && (await out(wt, ["hash-object", "--", rel])) === sha) {
        found = true;
        break;
      }
    }
    if (!found) check.unsavedFiles.push(rel);
  }
  for (const rel of staged) {
    const blob = (await ask(sourceRoot, ["ls-files", "-s", "--", rel], `the index entry for ${rel}`)).split(/\s+/)[1];
    if (blob && !(await hasObject(bareRepoPath, blob)) && !check.unsavedFiles.includes(rel)) {
      check.unsavedFiles.push(`${rel} (staged)`);
    }
  }

  // Submodule checkouts: local changes, or a HEAD no remote has.
  const modulePaths = ((await out(sourceRoot, ["config", "-f", ".gitmodules", "--get-regexp", "path"], no)) ?? "")
    .split("\n")
    .filter(Boolean)
    .map((l) => l.slice(l.indexOf(" ") + 1));
  for (const path of modulePaths) {
    const dir = resolve(sourceRoot, path);
    if (!(await fsExists(resolve(dir, ".git")))) continue;
    const problems: string[] = [];
    if ((await ask(dir, ["status", "--porcelain"], `submodule ${path}`)).trim() !== "") problems.push("uncommitted changes");
    const unpushed = await ask(dir, ["rev-list", "-n", "1", "HEAD", "--branches", "--not", "--remotes"], `submodule ${path}`);
    if (unpushed.trim()) problems.push("commits on no remote");
    if (problems.length > 0) check.submodules.push(`${path} (${problems.join(", ")})`);
  }

  const bareRemotes = new Map<string, string>();
  for (const name of ((await out(bareRepoPath, ["remote"])) ?? "").split("\n").filter(Boolean)) {
    bareRemotes.set(name, (await out(bareRepoPath, ["remote", "get-url", name])) ?? "");
  }
  for (const r of await listRemotes(sourceRoot)) {
    const url = bareRemotes.get(r.name);
    if (url === undefined) check.remotes.push(redactUrls(`${r.name} (${r.url}) is missing`));
    else if (url !== r.url) check.remotes.push(redactUrls(`${r.name} points at ${url}, the source at ${r.url}`));
  }

  for (const path of zsplit(
    await out(sourceRoot, ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"])
  )) {
    const bytes = await sizeOnDisk(resolve(sourceRoot, path));
    check.ignored.push({ path, kib: bytes === null ? null : Math.ceil(bytes / 1024) });
  }

  // Where the source keeps its hooks. Read the config file directly: asking git (`--git-path hooks`)
  // would report our own core.hooksPath override, not the source's.
  // Hooks and config live in the common dir, which differs from the git dir for a linked worktree.
  const gitDir = await out(sourceRoot, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (gitDir) {
    const configured = await out(sourceRoot, ["config", "--file", resolve(gitDir, "config"), "--get", "core.hooksPath"], no);
    const hooksDir = configured ? resolve(sourceRoot, configured) : resolve(gitDir, "hooks");
    if (await fsExists(hooksDir)) {
      check.hooks = (await readdir(hooksDir)).filter((f) => !f.endsWith(".sample")).sort();
    }
  }

  const keys = ((await out(sourceRoot, ["config", "--local", "--list", "--name-only"])) ?? "").split("\n");
  check.config = [...new Set(keys.filter((k) => k && !MANAGED_CONFIG.test(k)))];

  return check;
}
