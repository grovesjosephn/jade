import { dirname, resolve } from "path";
import { getWorkspacePath } from "./layout.ts";
import { type FileSystemBackend, realFileSystemBackend } from "../adapters/fs-backend.ts";
import { inWork } from "../runtime/run-context.ts";

export function getEnvDirPath(hub: string): string {
  return resolve(hub, ".env");
}

export function getAppEnvSourcePath(hub: string, appName: string): string {
  return resolve(hub, ".env", appName, ".env");
}

/** Find stored .env files, relative to the app, preserving monorepo paths. */
async function listEnvPaths(dir: string, fs: FileSystemBackend): Promise<string[]> {
  const paths: string[] = [];
  if (await fs.pathExists(resolve(dir, ".env"))) paths.push(".env");
  for (const child of (await fs.listDirectories(dir)).sort()) {
    for (const path of await listEnvPaths(resolve(dir, child), fs)) {
      paths.push(`${child}/${path}`);
    }
  }
  return paths;
}

async function copyEnvFiles(
  hub: string,
  appName: string,
  worktreePath: string,
  fs: FileSystemBackend
): Promise<string[]> {
  const sourceDir = resolve(hub, ".env", appName);
  const paths = await listEnvPaths(sourceDir, fs);
  for (const path of paths) {
    const destPath = resolve(worktreePath, path);
    await fs.mkdirp(dirname(destPath));
    await fs.copyFile(resolve(sourceDir, path), destPath);
  }
  return paths;
}

/**
 * `jade fork` in a hub: give a new worktree the .env files of the worktree it
 * was forked from. Each path the hub stores for the app (and the root `.env`)
 * is taken from the source worktree when it has it, else from the store. A
 * file the new worktree already has (one moved across as untracked work, say)
 * is left alone. Returns the paths copied.
 */
export async function copyEnvFromWorktree(
  hub: string,
  appName: string,
  sourceWorktree: string,
  worktreePath: string,
  fs: FileSystemBackend = realFileSystemBackend
): Promise<string[]> {
  const storeDir = resolve(hub, ".env", appName);
  const paths = [...new Set([".env", ...(await listEnvPaths(storeDir, fs))])];
  const copied: string[] = [];
  for (const path of paths) {
    const dest = resolve(worktreePath, path);
    if (await fs.pathExists(dest)) continue;
    const fromSource = resolve(sourceWorktree, path);
    const fromStore = resolve(storeDir, path);
    const source = (await fs.pathExists(fromSource)) ? fromSource : (await fs.pathExists(fromStore)) ? fromStore : null;
    if (!source) continue;
    await fs.mkdirp(dirname(dest));
    await fs.copyFile(source, dest);
    copied.push(path);
  }
  return copied;
}

export async function copyEnvToWorktree(
  hub: string,
  appName: string,
  worktreePath: string,
  fs: FileSystemBackend = realFileSystemBackend
): Promise<boolean> {
  return (await copyEnvFiles(hub, appName, worktreePath, fs)).length > 0;
}

/**
 * `jade doctor`: copy the stored .env files into a worktree, leaving any that
 * are already there alone unless `overwrite` (a worktree doctor just made). A
 * failed copy is removed, and the root `.env` goes last: health checks look
 * only at that one, so until it exists a rerun picks the copy up again.
 */
export async function repairEnv(
  hub: string,
  appName: string,
  worktreePath: string,
  fs: FileSystemBackend,
  { overwrite }: { overwrite: boolean }
): Promise<void> {
  const sourceDir = resolve(hub, ".env", appName);
  const paths = await listEnvPaths(sourceDir, fs);
  for (const path of [...paths.filter((p) => p !== ".env"), ...paths.filter((p) => p === ".env")]) {
    const dest = resolve(worktreePath, path);
    // Listed rather than checked for, so a dangling link counts as a file that's there.
    const exists = (await fs.listEntries(dirname(dest))).includes(".env");
    if (exists && !overwrite) continue;
    try {
      await fs.mkdirp(dirname(dest));
      await fs.copyFile(resolve(sourceDir, path), dest);
    } catch (error) {
      if (!exists) await fs.remove(dest).catch(() => {});
      throw error;
    }
  }
}

/**
 * Make `sourceDir/.env` the app's stored .env (the one copied into new
 * worktrees), unless the app already has one. Returns whether it stored it.
 */
export async function adoptEnv(
  hub: string,
  appName: string,
  sourceDir: string,
  fs: FileSystemBackend = realFileSystemBackend
): Promise<boolean> {
  const store = getAppEnvSourcePath(hub, appName);
  const source = resolve(sourceDir, ".env");
  if ((await fs.pathExists(store)) || !(await fs.pathExists(source))) return false;
  await fs.mkdirp(dirname(store));
  await fs.copyFile(source, store);
  return true;
}

export interface SyncResult {
  copied: string[];
  skipped: string[];
}

export async function syncEnvToWorkspace(
  hub: string,
  workspaceName: string,
  appNames: readonly string[],
  fs: FileSystemBackend = realFileSystemBackend
): Promise<SyncResult> {
  const workspacePath = getWorkspacePath(hub, workspaceName);
  const copied: string[] = [];
  const skipped: string[] = [];

  for (const appName of appNames) {
    const worktreePath = resolve(workspacePath, appName);
    const paths = await inWork({ workspace: workspaceName, app: appName }, async () =>
      (await fs.pathExists(worktreePath)) ? copyEnvFiles(hub, appName, worktreePath, fs) : null
    );
    if (!paths) continue;
    if (paths.length > 0) {
      copied.push(...paths.map((path) => `${workspaceName}/${appName}/${path}`));
    } else {
      skipped.push(appName);
    }
  }

  return { copied, skipped };
}
