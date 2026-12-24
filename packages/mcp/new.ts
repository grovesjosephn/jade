import { lstat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { FileSystemBackend } from "../cli/src/adapters/fs-backend.ts";
import { resolveContext } from "../cli/src/core/context.ts";
import { getBarePath, getWorkspacePath } from "../cli/src/core/layout.ts";
import { isDirectCheckout } from "../cli/src/core/hub-scan.ts";
import { resolveAppsList } from "../cli/src/core/workspace-apps.ts";
import { addApp, addedApps, finishWorkspace, planWorkspace, recoverWorkspace, startCreation } from "../cli/src/core/workspace-create.ts";
import { getWorkspaceMetaPath } from "../cli/src/core/workspace-meta.ts";
import { chooseHomes, createStandaloneWorkspace, planStandaloneWorkspace } from "../cli/src/core/workspace-standalone.ts";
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
  const plan = await planWorkspace(hub, name, await fs.pathExists(path), disk);
  for (const app of apps) await rejectLink(resolve(bare, app));
  const { selected, invalid, alreadyPresent } = resolveAppsList(apps.join(","), plan.repos, plan.candidates);
  if (invalid.length) throw requestError(`Unknown app(s): ${invalid.join(", ")}`);
  if (!selected.length) throw requestError(`Workspace '${name}' already has all requested apps`);

  await fs.mkdirp(path);
  const creation = startCreation(plan, selected);
  // A failure is kept in `creation`.
  for (const app of selected) await addApp(creation, app, git).catch(() => {});
  const failed = creation.failed.map((f) => ({ name: f.name, error: String(f.error) }));
  const added = addedApps(creation);
  if (!added.length) {
    const found = await recoverWorkspace(creation, "failed", git, fs);
    const errors = failed.map((f) => f.error);
    for (const left of found.unregistered) errors.push(`Left ${left} untouched. Could not confirm it is a registered worktree.`);
    if (found.onDisk.length) {
      errors.push(`Git reported failure. In ${path} now: ${found.onDisk.join(", ")}` +
        `${found.recorded ? "" : " (couldn't record them in the workspace metadata)"}.`);
    }
    throw requestError(errors.join("\n"));
  }
  await finishWorkspace(creation, fs);
  return { name, path, apps: added, present: alreadyPresent, failed };
}
