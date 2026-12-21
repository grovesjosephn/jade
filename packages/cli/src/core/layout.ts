import { resolve, dirname, relative, sep, basename } from "path";
import { type FileSystemBackend, realFileSystemBackend } from "../adapters/fs-backend.ts";
import { readStandaloneMeta } from "./workspace-meta.ts";

/**
 * Find the hub by walking up from cwd looking for .bare directory
 */
export async function findHub(
  startPath: string = process.cwd(),
  fs: FileSystemBackend = realFileSystemBackend
): Promise<string | null> {
  let current = resolve(startPath);
  const root = resolve("/");

  while (current !== root) {
    const barePath = resolve(current, ".bare");
    if (await fs.pathExists(barePath)) {
      return current;
    }
    current = dirname(current);
  }

  return null;
}

/**
 * Validate that a path is a hub (has a .bare directory)
 */
export async function isHub(
  path: string,
  fs: FileSystemBackend = realFileSystemBackend
): Promise<boolean> {
  return await fs.pathExists(resolve(path, ".bare"));
}

/** Names jade can use as a directory, a git remote path and a gh repo name (apps and workspaces). */
const APP_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function isUsableName(name: string): boolean {
  return APP_NAME.test(name);
}

/**
 * Is a user-supplied value safe to hand git as a positional operand (a branch,
 * start point or URL)? Git reads a leading `-` as an option, and control
 * characters have no place in a ref or a URL.
 */
export function isSafeGitOperand(value: string): boolean {
  return value.length > 0 && !value.startsWith("-") && !/[\x00-\x1f\x7f]/.test(value);
}

/**
 * Get the path to the .bare directory
 */
export function getBarePath(hub: string): string {
  return resolve(hub, ".bare");
}

/**
 * Get the path to the main worktree
 */
export function getMainWorktreePath(hub: string): string {
  return resolve(hub, "main");
}

/**
 * Get the path to the workspace/ directory that contains non-main workspaces
 */
export function getWorktreeContainerPath(hub: string): string {
  return resolve(hub, "workspace");
}

/**
 * Get the full path for a named workspace.
 * "main" lives at <hub>/main; all others live under workspace/.
 */
export function getWorkspacePath(hub: string, workspaceName: string): string {
  if (workspaceName === "main") return resolve(hub, "main");
  return resolve(hub, "workspace", workspaceName);
}

/**
 * Determine which workspace a path lives in, relative to the hub.
 * "main" lives at <hub>/main; all other workspaces live at <hub>/workspace/<name>.
 * Returns null when the path is outside any workspace (e.g. the hub itself,
 * the .bare directory, or a path outside the hub).
 */
export function getCurrentWorkspace(hub: string, path: string): string | null {
  const rel = relative(hub, resolve(path));
  if (rel === "" || rel.startsWith("..")) return null;

  const parts = rel.split(sep);
  if (parts[0] === "main") return "main";
  if (parts[0] === "workspace" && parts[1]) return parts[1];
  return null;
}

/**
 * Get the path to the config file
 */
export function getConfigPath(hub: string): string {
  return resolve(hub, "jade.json");
}

/**
 * List all bare repositories in the .bare directory
 */
export async function listBareRepos(
  hub: string,
  fs: FileSystemBackend = realFileSystemBackend
): Promise<string[]> {
  const barePath = getBarePath(hub);

  if (!await fs.pathExists(barePath)) {
    return [];
  }

  return await fs.listDirectories(barePath);
}

/** A direct checkout has its own .git file or directory. A workspace holds checkouts one level deeper. */
export function isDirectCheckout(path: string, fs: FileSystemBackend = realFileSystemBackend): Promise<boolean> {
  return fs.pathExists(resolve(path, ".git"));
}

export async function currentHubWorkspace(hub: string, cwd: string, fs: FileSystemBackend): Promise<string | null> {
  const name = getCurrentWorkspace(hub, cwd);
  return name && await isDirectCheckout(getWorkspacePath(hub, name), fs) ? null : name;
}

/**
 * List all workspace names in the hub.
 * "main" is included first if it exists at the hub.
 * All other workspaces are discovered inside the workspace/ subdirectory.
 */
export async function listWorktreeDirs(
  hub: string,
  fs: FileSystemBackend = realFileSystemBackend
): Promise<string[]> {
  if (!await fs.pathExists(hub)) {
    return [];
  }

  const directories: string[] = [];

  if (await fs.pathExists(resolve(hub, "main")) && !(await isDirectCheckout(getMainWorktreePath(hub), fs))) {
    directories.push("main");
  }

  const containerPath = getWorktreeContainerPath(hub);
  if (!await fs.pathExists(containerPath)) {
    return directories;
  }

  for (const name of await fs.listDirectories(containerPath)) {
    if (!(await isDirectCheckout(resolve(containerPath, name), fs))) directories.push(name);
  }

  return directories;
}

/** Where a new pre-hub workspace goes, or why it can't be made */
export type StandalonePlacement =
  | {
      ok: true;
      /** `<homes' parent>/<name>` */
      path: string;
      /** One worktree per home, at `<path>/<repo>`, named after the home's directory */
      apps: { name: string; home: string; path: string }[];
    }
  | { ok: false; reason: string };

/**
 * Place a pre-hub workspace: it always goes beside the home clones it uses,
 * at `<homes' parent>/<name>/<repo>/`, even for one repo, so adding a second
 * repo later moves nothing. A folder of clones counts as those clones' parent.
 * Pure: whether something already sits there is standaloneTargetState's job.
 */
export function placeStandaloneWorkspace(name: string, homes: string[]): StandalonePlacement {
  if (!isUsableName(name)) {
    return { ok: false, reason: `"${name}" can't be a workspace name: use letters, digits, ".", "_" and "-", starting with a letter or digit` };
  }
  const unique = [...new Set(homes.map((h) => resolve(h)))];
  if (unique.length === 0) return { ok: false, reason: "a workspace needs at least one repo" };

  const parents = [...new Set(unique.map((h) => dirname(h)))];
  if (parents.length > 1) {
    return {
      ok: false,
      reason: `the repos live in different directories (${parents.join(", ")}); a workspace goes beside the clones it uses, so they must share one`,
    };
  }
  const clash = unique.find((h) => basename(h) === name);
  if (clash) return { ok: false, reason: `"${name}" is the name of the clone at ${clash}; pick another name` };

  const path = resolve(parents[0]!, name);
  return {
    ok: true,
    path,
    apps: unique.map((home) => ({ name: basename(home), home, path: resolve(path, basename(home)) })),
  };
}

/**
 * What already sits where a pre-hub workspace would go:
 *
 * - "free": nothing; the workspace can be made.
 * - "workspace": a jade workspace (it carries a standalone marker), which can be added to.
 * - "taken": anything else, which jade must refuse to use.
 */
export async function standaloneTargetState(
  path: string,
  fs: FileSystemBackend = realFileSystemBackend
): Promise<"free" | "workspace" | "taken"> {
  if (!(await fs.pathExists(path))) return "free";
  return (await readStandaloneMeta(path, fs)) ? "workspace" : "taken";
}
