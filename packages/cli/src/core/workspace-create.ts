import { resolve } from "path";
import type { FileSystemBackend } from "../adapters/fs-backend.ts";
import type { GitBackend } from "../adapters/git/backend.ts";
import { inWork } from "../runtime/run-context.ts";
import { copyEnvToWorktree } from "./env.ts";
import { listBareRepos } from "./hub-scan.ts";
import { getBarePath, getWorkspacePath } from "./layout.ts";
import { recordWorkspaceApps } from "./workspace-apps.ts";

/**
 * Making (or adding to) a workspace in a hub, for `jade new` and the MCP
 * server's `jade_new`. (Before a hub: workspace-standalone.ts.)
 *
 * The caller runs the steps, so it can report on them and be cancelled
 * between them: `planWorkspace`, pick apps, make the directory,
 * `startCreation`, `addApp` for each, then `finishWorkspace`. When no app was
 * added, or the run was cancelled part-way, `recoverWorkspace` instead.
 */

export interface WorkspacePlan {
  hub: string;
  name: string;
  path: string;
  /** The workspace's directory was already there */
  existing: boolean;
  /** Every app of the hub */
  repos: string[];
  /** Those not in the workspace yet */
  candidates: string[];
}

/** `existing` is whether the directory was there before the caller made it */
export async function planWorkspace(
  hub: string,
  name: string,
  existing: boolean,
  fs: FileSystemBackend
): Promise<WorkspacePlan> {
  const path = getWorkspacePath(hub, name);
  const repos = await listBareRepos(hub, fs);
  const candidates: string[] = [];
  for (const app of repos) if (!existing || !(await fs.pathExists(resolve(path, app)))) candidates.push(app);
  return { hub, name, path, existing, repos, candidates };
}

/** One run's progress. `addApp` fills it in. */
export interface Creation {
  plan: WorkspacePlan;
  chosen: string[];
  /** app -> the branch its new worktree is on */
  branches: Record<string, string>;
  failed: { name: string; error: unknown }[];
}

export function startCreation(plan: WorkspacePlan, chosen: string[]): Creation {
  return { plan, chosen, branches: {}, failed: [] };
}

/** The apps added so far, in the order they were chosen */
export const addedApps = ({ chosen, branches }: Creation) => chosen.filter((app) => Object.hasOwn(branches, app));

/**
 * Add one app's worktree, and return the branch it's on: the workspace's name,
 * or another when git can't use that one. New branches start from `from` when
 * given; `onFromIgnored` hears when the branch already exists. A failure is
 * noted in `creation` and thrown; the other apps can still be added.
 */
export function addApp(
  creation: Creation,
  app: string,
  git: GitBackend,
  { from, onFromIgnored }: { from?: string; onFromIgnored?: () => void } = {}
): Promise<string> {
  const { hub, name, path } = creation.plan;
  const repo = resolve(getBarePath(hub), app);
  return inWork({ workspace: name, app }, async () => {
    try {
      if (from && (await git.listBranches(repo)).includes(name)) onFromIgnored?.();
      const branch = (await git.worktreeAdd(repo, resolve(path, app), name, from ? { from } : undefined)) ?? name;
      creation.branches[app] = branch;
      return branch;
    } catch (error) {
      creation.failed.push({ name: app, error });
      throw error;
    }
  });
}

/** Record what was added in the workspace's metadata and copy each app's .env files; returns the apps that had any */
export async function finishWorkspace(creation: Creation, fs: FileSystemBackend): Promise<string[]> {
  const { plan, chosen, branches, failed } = creation;
  const { hub, name, path, existing, repos } = plan;
  await recordWorkspaceApps(path, name, existing, chosen, failed.map((f) => f.name), branches, repos, fs);

  const envCopied: string[] = [];
  // Not for a failed app: copying makes the parent directory, and it would look present on retry.
  for (const app of addedApps(creation)) {
    const copied = await inWork({ workspace: name, app }, () => copyEnvToWorktree(hub, app, resolve(path, app), fs));
    if (copied) envCopied.push(app);
  }
  return envCopied;
}

export interface Recovery {
  /** The chosen apps that turned out to have a worktree */
  onDisk: string[];
  /** Directories left alone because git doesn't list them as worktrees */
  unregistered: string[];
  /** `onDisk` could be recorded in the workspace's metadata */
  recorded: boolean;
  /** Nothing was there, so the directory this run made is gone again */
  removed: boolean;
}

/**
 * After a cancellation, or when every add reported failure: make the workspace
 * match what is on disk, not what this run had finished bookkeeping for. Git
 * can make a worktree and then fail, or be cancelled before its result came
 * back, so every chosen app's directory is checked:
 *
 * - after a reported failure, plain unregistered directories are left alone;
 * - recovered worktrees are recorded in the workspace metadata (their branch
 *   read from git, else the workspace name), so `jade workspace remove`
 *   cleans it up like any other;
 * - nothing is deleted except the workspace directory itself, and only when
 *   it is new and empty (removeEmptyDir refuses anything else), so a
 *   registered worktree can never be removed out from under git.
 *
 * Never rejects.
 */
export async function recoverWorkspace(
  { plan, chosen, branches: finished }: Creation,
  why: "cancelled" | "failed",
  git: GitBackend,
  fs: FileSystemBackend
): Promise<Recovery> {
  const { hub, name, path, existing, repos } = plan;
  const succeeds = (done: Promise<unknown>) => done.then(() => true, () => false);

  const branches: Record<string, string> = {};
  const unregistered: string[] = [];
  for (const app of chosen) {
    const appPath = resolve(path, app);
    if (!(await fs.pathExists(appPath).catch(() => false))) continue;
    await inWork({ workspace: name, app }, async () => {
      if (why === "cancelled") {
        branches[app] = finished[app] ?? (await git.currentBranch(appPath).catch(() => name));
        return;
      }
      const trees = await git.worktreeList(resolve(getBarePath(hub), app)).catch(() => []);
      const registered = trees.find((tree) => resolve(tree.path) === appPath);
      if (registered) branches[app] = registered.branch || name;
      else unregistered.push(appPath);
    });
  }

  const onDisk = Object.keys(branches);
  if (onDisk.length === 0) {
    const removed = !existing && (await succeeds(fs.removeEmptyDir(path)));
    return { onDisk, unregistered, recorded: false, removed };
  }
  const recorded = await succeeds(recordWorkspaceApps(path, name, existing, onDisk, [], branches, repos, fs));
  return { onDisk, unregistered, recorded, removed: false };
}
