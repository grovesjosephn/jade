import { basename, dirname, resolve } from "path";
import { type FileSystemBackend, realFileSystemBackend } from "../adapters/fs-backend.ts";
import { type GitDiscoveryBackend, type ListedWorktree, type RepoLocation, realGitDiscoveryBackend } from "../adapters/git/discovery.ts";
import { resolveHub } from "./hub.ts";
import { findHub } from "./layout.ts";
import { currentHubWorkspace } from "./hub-scan.ts";
import { hasWorkspaceMarker, readStandaloneMeta } from "./workspace-meta.ts";
import { inWork } from "../runtime/run-context.ts";

/**
 * Where jade is: worked out from the directories and repos around the current
 * directory, never asked of the user (docs/design/journey.md, "Inferring the
 * stage"). Resolving a context only reads; it never moves or writes anything.
 */

/**
 * - hub: a hub (`.bare/`) above the current directory.
 * - parallel: one home clone with jade workspaces made from it.
 * - multi: jade workspaces that, together, use more than one home.
 * - solo: inside a clone that has no jade workspaces yet.
 * - folder: not in a repo, but the directory's children are clones.
 * - none: none of the above.
 */
export type Stage = "hub" | "parallel" | "multi" | "solo" | "folder" | "none";

/** An app's home before the hub: the user's own clone, which owns the app's worktrees */
export interface Home {
  /** The clone's directory name, which is also the app's directory name in a workspace */
  name: string;
  /** The clone's root */
  path: string;
  /** origin/HEAD, else main, else master; null when none of them exists */
  defaultBranch: string | null;
  /** Set when the clone has no commits yet (a fresh `git init`), so nothing can branch from it */
  empty?: true;
}

/** One app of a pre-hub workspace, as its marker records it */
export interface StandaloneApp {
  name: string;
  /** `<workspace>/<name>` */
  path: string;
  /** The branch the marker records for it */
  branch: string;
  /** The home that owns this worktree, read from git; null when the worktree is missing or isn't one */
  home: string | null;
}

/** A workspace made by jade before the hub: a directory carrying a standalone marker */
export interface StandaloneWorkspace {
  name: string;
  path: string;
  apps: StandaloneApp[];
}

/** A worktree of a home that jade didn't make: listed and switchable, never changed or removed */
export interface UnmanagedWorktree {
  path: string;
  home: string;
  /** null on a detached HEAD */
  branch: string | null;
  head: string;
}

export interface PreHubContext {
  stage: Exclude<Stage, "hub" | "none">;
  /** Every home in view, sorted by path */
  homes: Home[];
  /**
   * The home the current directory is in (its clone, or a worktree of it
   * that jade didn't make). null inside a jade workspace and in a folder.
   */
  currentHome: string | null;
  /** The jade workspace the current directory is in, if any */
  current: StandaloneWorkspace | null;
  /** jade's workspaces of the homes in view (managed), sorted by path */
  workspaces: StandaloneWorkspace[];
  /** Worktrees of the homes in view that jade didn't make, sorted by path */
  unmanaged: UnmanagedWorktree[];
}

export type JadeContext =
  | {
      stage: "hub";
      hub: string;
      /** The hub workspace the current directory is in ("main" or a name), if any */
      workspace: string | null;
    }
  | PreHubContext
  | { stage: "none" };

export interface ContextDeps {
  fs?: FileSystemBackend;
  git?: GitDiscoveryBackend;
}

interface Env {
  fs: FileSystemBackend;
  git: GitDiscoveryBackend;
}

/**
 * Work out the stage from `cwd`. The first rule that matches wins:
 *
 * 1. A hub above `cwd` → hub. Checked with the filesystem only (no git), since
 *    every command will start here.
 * 2. Inside a jade workspace (walking up to a standalone marker) → parallel or
 *    multi, by how many homes it and its sibling workspaces use.
 * 3. Inside a clone (or a hand-made worktree of one) → its jade workspaces:
 *    parallel or multi if there are any, else solo.
 * 4. Not in a repo, but children are clones → folder.
 * 5. Otherwise → none.
 */
export async function resolveContext(cwd: string, deps: ContextDeps = {}): Promise<JadeContext> {
  const env: Env = { fs: deps.fs ?? realFileSystemBackend, git: deps.git ?? realGitDiscoveryBackend };

  // Rule 1.
  const hub = await findHub(cwd, env.fs);
  if (hub) return { stage: "hub", hub, workspace: await currentHubWorkspace(hub, cwd, env.fs) };

  // Git reports real paths; compare like with like.
  const here = await env.git.canonical(cwd);

  // Rule 2.
  const marked = await findStandaloneWorkspace(here, env.fs);
  if (marked) {
    const view = await explore([], [marked], env);
    return {
      stage: view.homes.length > 1 ? "multi" : "parallel",
      ...view,
      currentHome: null,
      current: view.workspaces.find((w) => w.path === marked) ?? null,
    };
  }

  // Rule 3.
  let location = await env.git.classify(here);
  // A submodule's checkout belongs to its superproject's clone.
  for (let depth = 0; location.kind === "submodule" && depth < 8; depth++) {
    location = await env.git.classify(location.superproject);
  }
  const home = homeOf(location);
  if (home) {
    const view = await explore([home], [], env);
    const stage = view.workspaces.length === 0 ? "solo" : view.homes.length > 1 ? "multi" : "parallel";
    return { stage, ...view, currentHome: home, current: null };
  }

  // Rule 4.
  if (location.kind === "none") {
    const clones = await scanForClones(here, env);
    if (clones.length > 0) {
      const view = await explore(clones, [], env);
      return { stage: "folder", ...view, currentHome: null, current: null };
    }
  }

  // Rule 5.
  return { stage: "none" };
}

/**
 * The home clone for rule 3: the clone itself, or the main checkout a linked
 * worktree hangs off. A worktree of a bare repo outside a hub isn't a clone
 * jade can use as a home, so it doesn't match.
 */
function homeOf(location: RepoLocation): string | null {
  if (location.kind === "clone") return location.root;
  if (location.kind === "worktree" && !location.homeIsBare) return location.home;
  return null;
}

/**
 * The worktrees `explore` listed for a context's homes. A context describes one
 * moment, so what git said then belongs to it, and is gone when it is.
 */
const listings = new WeakMap<Home[], ListedWorktree[]>();

/** Every worktree of the context's homes (`only` those it accepts), by path; asks git only when resolving the context didn't */
export async function contextWorktrees(
  context: PreHubContext,
  git: GitDiscoveryBackend,
  only: (home: Home) => boolean = () => true
): Promise<Map<string, ListedWorktree>> {
  const known = listings.get(context.homes);
  if (known) return new Map(known.map((wt) => [wt.path, wt]));
  const listed = new Map<string, ListedWorktree>();
  for (const home of context.homes.filter(only)) {
    for (const wt of await inWork({ app: home.name }, () => git.listWorktrees(home.path))) listed.set(wt.path, wt);
  }
  return listed;
}

/** Walk up from `start` (inclusive) to the nearest directory with a standalone marker */
async function findStandaloneWorkspace(start: string, fs: FileSystemBackend): Promise<string | null> {
  let current = resolve(start);
  while (true) {
    if (await readStandaloneMeta(current, fs)) return current;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

/**
 * Clones among the direct children of `folder`, one level only. Skipped:
 * hidden directories, directories with a jade marker (jade's own workspaces),
 * and anything that isn't the main checkout of a non-bare repo (bare repos,
 * submodules, linked worktrees). A child without its own `.git` is skipped
 * before asking git, so a folder of many plain directories costs no git
 * calls, and a child counts only when it is a repo's root itself.
 */
async function scanForClones(folder: string, env: Env): Promise<string[]> {
  const clones: string[] = [];
  for (const name of await env.fs.listDirectories(folder)) {
    const child = resolve(folder, name);
    if (await isHomeClone(child, env)) clones.push(child);
  }
  return clones;
}

/**
 * Whether `path` can be a home: the root of an ordinary clone's main checkout,
 * and not one of jade's workspace folders. Bare repos, submodules and linked
 * worktrees don't count. `path` must be canonical (as git reports paths).
 */
export async function isHomeClone(path: string, deps: ContextDeps = {}): Promise<boolean> {
  const fs = deps.fs ?? realFileSystemBackend;
  const git = deps.git ?? realGitDiscoveryBackend;
  if (await hasWorkspaceMarker(path, fs)) return false;
  if (!(await fs.pathExists(resolve(path, ".git")))) return false;
  const location = await inWork({ app: basename(path) }, () => git.classify(path));
  return location.kind === "clone" && location.root === path;
}

/**
 * From some homes and some workspaces, find everything connected to them:
 * each home's worktrees, split into jade's workspaces (their directory carries
 * a standalone marker that lists them) and hand-made ones, and the homes of
 * every workspace found. Repeats until nothing new turns up, so siblings of
 * siblings are included and the result is the same from any starting point.
 */
async function explore(
  seedHomes: string[],
  seedWorkspaces: string[],
  env: Env
): Promise<Pick<PreHubContext, "homes" | "workspaces" | "unmanaged">> {
  const workspaces = new Map<string, StandaloneWorkspace | null>();
  const visited = new Set<string>();
  const queue = [...seedHomes];
  const unmanaged: UnmanagedWorktree[] = [];
  const listed: ListedWorktree[] = [];

  const load = async (dir: string): Promise<StandaloneWorkspace | null> => {
    if (workspaces.has(dir)) return workspaces.get(dir) ?? null;
    workspaces.set(dir, null);
    const workspace = await loadStandaloneWorkspace(dir, env);
    workspaces.set(dir, workspace);
    for (const app of workspace?.apps ?? []) if (app.home) queue.push(app.home);
    return workspace;
  };

  for (const dir of seedWorkspaces) await load(dir);

  while (queue.length > 0) {
    const home = queue.shift()!;
    if (visited.has(home)) continue;
    visited.add(home);
    for (const worktree of await inWork({ app: basename(home) }, () => env.git.listWorktrees(home))) {
      listed.push(worktree);
      if (worktree.isMain || worktree.prunable) continue;
      const workspace = await load(dirname(worktree.path));
      if (workspace?.apps.some((app) => app.path === worktree.path)) continue;
      unmanaged.push({ path: worktree.path, home, branch: worktree.branch, head: worktree.head });
    }
  }

  const byPath = <T extends { path: string }>(a: T, b: T) => a.path.localeCompare(b.path);
  const homes = await Promise.all(
    [...visited].map((path) =>
      inWork({ app: basename(path) }, async (): Promise<Home> => {
        const defaultBranch = await env.git.defaultBranch(path);
        // Only a repo without a default branch can be empty, so most homes skip the extra call.
        const empty = defaultBranch === null && !(await env.git.hasCommits(path));
        return { name: basename(path), path, defaultBranch, ...(empty ? { empty: true as const } : {}) };
      })
    )
  );
  listings.set(homes, listed);
  return {
    homes: homes.sort(byPath),
    workspaces: [...workspaces.values()].filter((w): w is StandaloneWorkspace => w !== null).sort(byPath),
    unmanaged: unmanaged.sort(byPath),
  };
}

/**
 * Read a pre-hub workspace from its marker. Each app's home comes from git
 * (the worktree's common dir), never from the marker.
 */
async function loadStandaloneWorkspace(dir: string, env: Env): Promise<StandaloneWorkspace | null> {
  const meta = await readStandaloneMeta(dir, env.fs);
  if (!meta) return null;
  const workspace = meta.name ?? basename(dir);
  const apps = await Promise.all(
    Object.entries(meta.branches).map(async ([name, branch]): Promise<StandaloneApp> => {
      const path = resolve(dir, name);
      const location = await inWork({ workspace, app: name }, () => env.git.classify(path));
      // The app's own worktree, not a repo further up that happens to contain the path.
      const home = location.kind === "worktree" && location.root === path ? location.home : null;
      return { name, path, branch, home };
    })
  );
  return { name: workspace, path: dir, apps: apps.sort((a, b) => a.name.localeCompare(b.name)) };
}

/**
 * Where a command runs: the hub it works in, or (with no hub) the pre-hub
 * context around the current directory.
 *
 * - `--hub` (or the deprecated `-w`) names a hub explicitly, and then no
 *   discovery runs at all: jade never guesses past what it was told.
 * - Otherwise the nearest hub above `cwd` wins (rule 1), and only when there
 *   is none is the context resolved.
 */
export type CommandLocation = { stage: "hub"; hub: string } | PreHubContext | { stage: "none" };

export async function resolveLocation(
  args: { hub?: unknown; workspace?: unknown },
  deps: ContextDeps & { cwd?: string } = {}
): Promise<CommandLocation> {
  const fs = deps.fs ?? realFileSystemBackend;
  const cwd = deps.cwd ?? process.cwd();
  const hub = await resolveHub(args, fs, cwd);
  if (hub) return { stage: "hub", hub };
  const context = await resolveContext(cwd, { fs, git: deps.git });
  // resolveHub already looked for a hub above cwd, so one can only appear here by a race.
  if (context.stage === "hub") return { stage: "hub", hub: context.hub };
  return context;
}

/** The directory that holds every home in view: the home itself for one, else their shared parent */
export function homesScope(homes: Home[]): string {
  if (homes.length === 1) return homes[0]!.path;
  const parents = [...new Set(homes.map((h) => dirname(h.path)))];
  return parents.length === 1 ? parents[0]! : homes[0]?.path ?? "";
}
