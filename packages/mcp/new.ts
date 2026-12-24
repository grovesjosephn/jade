import { lstat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { FileSystemBackend } from "../cli/src/adapters/fs-backend.ts";
import { resolveContext } from "../cli/src/core/context.ts";
import { copyEnvToWorktree } from "../cli/src/core/env.ts";
import { getBarePath, getWorkspacePath } from "../cli/src/core/layout.ts";
import { isDirectCheckout, listBareRepos } from "../cli/src/core/hub-scan.ts";
import { recordWorkspaceApps, resolveAppsList } from "../cli/src/core/workspace-apps.ts";
import { getWorkspaceMetaPath } from "../cli/src/core/workspace-meta.ts";
import { chooseHomes, createStandaloneWorkspace, planStandaloneWorkspace } from "../cli/src/core/workspace-standalone.ts";
import { inWork } from "../cli/src/runtime/index.ts";
import { requestError } from "./errors.ts";
import type { Project } from "./service.ts";

async function rejectLink(path: string) {
  const entry = await lstat(path).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (entry?.isSymbolicLink()) throw requestError(`Refusing symbolic link: ${path}`);
}

// Git may have checked out symlinks at any depth before Jade copies .env files.
async function checkPath(path: string) {
  for (let part = path; part !== dirname(part); part = dirname(part)) await rejectLink(part);
}

const refuseLinks = (disk: FileSystemBackend): FileSystemBackend => ({
  ...disk,
  async mkdirp(path) {
    await checkPath(path);
    await disk.mkdirp(path);
  },
  async copyFile(source, destination) {
    await checkPath(source);
    await checkPath(destination);
    await disk.copyFile(source, destination);
  },
  async listDirectories(path) {
    await checkPath(path);
    return disk.listDirectories(path);
  },
});

/** Refuse to write through symbolic links in a workspace */
export async function checkDestination(path: string, apps: string[]) {
  await rejectLink(dirname(path));
  await rejectLink(path);
  await rejectLink(getWorkspaceMetaPath(path));
  for (const app of apps) await rejectLink(resolve(path, app));
}

export async function newWorkspace({ cwd, git, fs: disk, discovery }: Project, name: string, apps: string[]) {
  const fs = refuseLinks(disk);
  const context = await resolveContext(cwd, { fs: disk, git: discovery });
  if (context.stage === "none") throw requestError("No Jade hub or Git clones found.");
  if (context.stage !== "hub") {
    const choice = chooseHomes(context, { apps: apps.join(",") });
    if (choice.kind === "error") throw requestError(choice.message);
    const plan = await planStandaloneWorkspace(name, choice.homes, {}, fs);
    if (!plan.ok) throw requestError(plan.reason);
    await checkDestination(plan.path, apps);
    const { path, results } = await createStandaloneWorkspace(plan, git, fs);
    const added = results.filter((r) => r.status === "added").map((r) => r.name);
    const failed = results.filter((r) => r.status === "failed");
    if (!added.length) throw requestError(failed.map((r) => r.error).join("\n"));
    return { name, path, apps: added, present: plan.present, failed };
  }

  const { hub } = context;
  const path = getWorkspacePath(hub, name);
  const bare = getBarePath(hub);
  await rejectLink(bare);
  await checkDestination(path, apps);
  if (await isDirectCheckout(path, fs)) throw requestError(`Workspace name already used by a Git checkout: ${name}`);
  const repos = await listBareRepos(hub, disk);
  const candidates = [];
  for (const app of apps) {
    await rejectLink(resolve(bare, app));
    if (!(await fs.pathExists(resolve(path, app)))) candidates.push(app);
  }
  const { selected, invalid, alreadyPresent } = resolveAppsList(apps.join(","), repos, candidates);
  if (invalid.length) throw requestError(`Unknown app(s): ${invalid.join(", ")}`);
  if (!selected.length) throw requestError(`Workspace '${name}' already has all requested apps`);

  const existing = await fs.pathExists(path);
  await fs.mkdirp(path);
  const branches: Record<string, string> = {};
  const failed = [];
  for (const app of selected) {
    try {
      branches[app] =
        (await inWork({ workspace: name, app }, () =>
          git.worktreeAdd(resolve(bare, app), resolve(path, app), name)
        )) ?? name;
    } catch (error) {
      failed.push({ name: app, error: String(error) });
    }
  }
  const added = Object.keys(branches);
  if (!added.length) {
    if (!existing) await fs.removeEmptyDir(path);
    throw requestError(failed.map((r) => r.error).join("\n"));
  }
  await recordWorkspaceApps(path, name, existing, selected, failed.map((r) => r.name), branches, repos, fs);
  for (const app of added) {
    await inWork({ workspace: name, app }, () => copyEnvToWorktree(hub, app, resolve(path, app), fs));
  }
  return { name, path, apps: added, present: alreadyPresent, failed };
}
