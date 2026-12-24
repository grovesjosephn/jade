import { relative, resolve, sep } from "path";
import { type FileSystemBackend, realFileSystemBackend } from "../adapters/fs-backend.ts";
import { getBarePath, getCurrentWorkspace, getMainWorktreePath, getWorkspacePath, getWorktreeContainerPath } from "./layout.ts";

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

/**
 * The checkout `cwd` is in when jade didn't make it: a clone or a worktree
 * somewhere in the hub other than `main/<app>` or `workspace/<name>/<app>`.
 * null at the hub's top level, in a workspace and in its apps (a repo nested
 * inside an app belongs to the app). Reads the filesystem only.
 */
export async function findUnmanagedCheckout(
  hub: string,
  cwd: string,
  fs: FileSystemBackend = realFileSystemBackend
): Promise<string | null> {
  const rel = relative(hub, resolve(cwd));
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`)) return null;
  const parts = rel.split(sep);
  // How deep a workspace directory is here; its apps are one level below.
  const depth = parts[0] === "main" ? 1 : parts[0] === "workspace" ? 2 : 0;
  // The outermost checkout decides.
  for (let i = Math.max(depth, 1); i <= parts.length; i++) {
    const dir = resolve(hub, ...parts.slice(0, i));
    if (depth > 0 && i === depth + 1 && (await fs.pathExists(resolve(getBarePath(hub), parts[i - 1]!)))) return null;
    if (await isDirectCheckout(dir, fs)) return dir;
  }
  return null;
}

/** The refusal for a command that won't guess a workspace from inside an unmanaged checkout */
export function insideUnmanaged(checkout: string, hint: string): string {
  return `${checkout} is a Git checkout jade doesn't manage, so there's no current workspace here. ${hint}`;
}

/**
 * The workspace `cwd` is in, for every command that works on "the current
 * workspace". Being under `workspace/<name>/` isn't enough: inside a checkout
 * jade didn't make there is no current workspace.
 */
export async function currentHubWorkspace(
  hub: string,
  cwd: string,
  fs: FileSystemBackend = realFileSystemBackend
): Promise<string | null> {
  const name = getCurrentWorkspace(hub, cwd);
  return name && (await findUnmanagedCheckout(hub, cwd, fs)) ? null : name;
}

/**
 * Why nothing can be put in (or run through) a workspace's directory: it's
 * itself a Git checkout, so an app in it would be nested in that checkout, or
 * be one of its source directories. null when it's free or a workspace.
 */
export async function directCheckoutProblem(
  hub: string,
  workspace: string,
  fs: FileSystemBackend = realFileSystemBackend
): Promise<string | null> {
  const path = getWorkspacePath(hub, workspace);
  return (await isDirectCheckout(path, fs)) ? `'${workspace}' is a Git checkout, not a workspace (${path})` : null;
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
