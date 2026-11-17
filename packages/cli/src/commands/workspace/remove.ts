import { defineCommand } from "citty";
import { resolve } from "path";
import { intro, outro, cancel, log, spinner } from "../../adapters/ui.ts";
import { getBarePath, getWorkspacePath, listBareRepos } from "../../core/layout.ts";
import { type GitBackend, realGitBackend } from "../../adapters/git-backend.ts";
import { GitError } from "../../adapters/git-process.ts";
import { type FileSystemBackend, realFileSystemBackend } from "../../adapters/fs-backend.ts";
import { hubArgs, resolveHub } from "../../core/hub.ts";
import { parseAppNames, resolveWorkspace } from "../../core/workspace.ts";
import { expectedBranch, readWorkspaceMeta, withoutApps, writeWorkspaceMeta } from "../../core/workspace-meta.ts";

/**
 * Delete branch `name` in each of `apps` that has it locally, and report the
 * outcome. Unmerged branches are skipped unless `force`; an unpublished app's
 * unmerged branch is never force-deleted, since it has no other copy.
 */
async function deleteWorkspaceBranches(
  git: GitBackend,
  fs: FileSystemBackend,
  hub: string,
  name: string,
  apps: string[],
  force: boolean
): Promise<void> {
  const barePath = getBarePath(hub);
  const branchSpinner = spinner();
  branchSpinner.start(`Deleting branch '${name}'`);
  const deleted: string[] = [];
  const skipped: string[] = [];
  const notForced: string[] = [];
  const failed: string[] = [];

  // Only apps that have the branch locally; the rest have nothing to delete.
  const withBranch: string[] = [];
  for (const appName of apps) {
    if (await git.hasLocalBranch(resolve(barePath, appName), name)) withBranch.push(appName);
  }

  for (const appName of withBranch) {
    const mainAppPath = resolve(hub, "main", appName);
    if (await fs.pathExists(mainAppPath)) {
      const unpublished = force && !(await git.hasOrigin(resolve(barePath, appName)));
      try {
        await git.deleteBranch(mainAppPath, name, force && !unpublished);
        deleted.push(appName);
      } catch (error) {
        const reason =
          error instanceof GitError
            ? (error.stderr.trim().split("\n")[0] ?? "")
            : error instanceof Error
              ? error.message
              : String(error);
        if (/not fully merged/.test(reason)) (unpublished ? notForced : skipped).push(appName);
        else failed.push(`${appName} (${reason.replace(/^error:\s*/, "")})`);
      }
    }
  }

  branchSpinner.stop(
    withBranch.length > 0 ? `Branch deletion complete` : `No app has a local branch '${name}'`
  );

  if (deleted.length > 0) {
    log.success(`Deleted branch '${name}' in: ${deleted.join(", ")}`);
  }
  if (skipped.length > 0) {
    log.warn(
      `Skipped (unmerged changes): ${skipped.join(", ")}` +
      (!force ? `\n  Use -f to force delete` : "")
    );
  }
  if (failed.length > 0) {
    log.warn(`Could not delete branch '${name}' in: ${failed.join(", ")}`);
  }
  if (notForced.length > 0) {
    log.warn(
      `Kept, unmerged and never published (no other copy): ${notForced.join(", ")}\n` +
      `  Delete by hand if you're sure: git -C .bare/<app> branch -D ${name}`
    );
  }
}

/**
 * Take `appsArg`'s apps out of the workspace and leave the rest of it alone:
 * remove their worktrees, stop listing them in its metadata so status and
 * doctor don't report them missing, and with `deleteBranches` delete branch
 * `name` in them. Naming an app that is listed but has no worktree just drops
 * the entry.
 */
async function removeApps(
  git: GitBackend,
  fs: FileSystemBackend,
  hub: string,
  name: string,
  appsArg: string,
  deleteBranches: boolean,
  force: boolean
): Promise<void> {
  const workspace = await resolveWorkspace(hub, name, fs);
  const hubApps = workspace.apps.map((a) => a.name);
  const requested = parseAppNames(appsArg);

  if (requested.length === 0) {
    cancel(`Name at least one app: --apps app1,app2`);
    process.exit(1);
  }
  const unknown = requested.filter((a) => !hubApps.includes(a));
  if (unknown.length > 0) {
    cancel(`Unknown app(s): ${unknown.join(", ")}. Available: ${hubApps.join(", ")}`);
    process.exit(1);
  }

  const meta = await readWorkspaceMeta(workspace.path, fs);
  const present = workspace.apps.filter((a) => a.present).map((a) => a.name);
  const toRemove = requested.filter((a) => present.includes(a));
  // Expected here but with no worktree: only the metadata needs to change.
  const listed = requested.filter((a) => !present.includes(a) && expectedBranch(name, a, meta) !== null);
  const absent = requested.filter((a) => !toRemove.includes(a) && !listed.includes(a));

  if (absent.length > 0) {
    log.warn(`Not in workspace '${name}', skipping: ${absent.join(", ")}`);
  }
  if (toRemove.length === 0 && listed.length === 0) {
    cancel(`Nothing to remove from workspace '${name}'.`);
    process.exit(1);
  }
  if (toRemove.length > 0 && toRemove.length === present.length) {
    cancel(
      `That's every app in workspace '${name}'. To remove the workspace, run: jade workspace remove ${name}`
    );
    process.exit(1);
  }

  // git worktree remove runs with -f, so anything only in the worktree is lost.
  // The branch stays, so its commits are safe; a detached HEAD's may not be.
  if (!force) {
    const risks: string[] = [];
    for (const app of toRemove) {
      const appPath = resolve(workspace.path, app);
      try {
        const st = await git.status(appPath);
        if (st.staged + st.unstaged + st.untracked > 0) risks.push(`${app}: uncommitted changes`);
        if ((await git.currentBranch(appPath)) === "HEAD") {
          risks.push(`${app}: detached HEAD (commits made there may be on no branch)`);
        }
      } catch {
        // A worktree git can't read is reported by `jade status`; don't block on it.
      }
    }
    if (risks.length > 0) {
      cancel(
        `Nothing removed: these worktrees hold work that would be lost.\n` +
          risks.map((r) => `  - ${r}`).join("\n") +
          `\n  Commit or stash what you need, or re-run with -f to remove them anyway.`
      );
      process.exit(1);
    }
  }

  const removed: string[] = [];
  const barePath = getBarePath(hub);
  const s = spinner();
  s.start(`Removing apps from '${name}'`);
  for (const app of toRemove) {
    const appPath = resolve(workspace.path, app);
    try {
      await git.worktreeRemove(resolve(barePath, app), appPath);
      if (await fs.pathExists(appPath)) await fs.remove(appPath);
      removed.push(app);
      s.message(`Removed ${app}`);
    } catch (error) {
      log.warn(`Could not remove ${app}: ${error}`);
    }
  }
  s.stop(removed.length > 0 ? `Removed from workspace/${name}/: ${removed.join(", ")}` : `No apps removed`);

  const forgotten = [...removed, ...listed];
  if (forgotten.length > 0) {
    const remain = present.filter((a) => !removed.includes(a));
    await writeWorkspaceMeta(workspace.path, withoutApps(meta, name, forgotten, remain), fs);
    if (listed.length > 0) log.success(`No longer expected in '${name}': ${listed.join(", ")}`);
  }

  if (deleteBranches && removed.length > 0) {
    await deleteWorkspaceBranches(git, fs, hub, name, removed, force);
  }

  if (removed.length < toRemove.length) {
    cancel(`Some apps could not be removed from '${name}'.`);
    process.exit(1);
  }
  outro(`Workspace '${name}' updated`);
}

export function makeWorkspaceRemoveCommand(
  git: GitBackend = realGitBackend,
  fs: FileSystemBackend = realFileSystemBackend
) {
  return defineCommand({
    meta: {
      name: "remove",
      description: "Remove a workspace, or with --apps only some of its apps",
    },
    args: {
      name: {
        type: "positional",
        description: "Workspace name to remove",
        required: true,
      },
      apps: {
        type: "string",
        description: "Comma-separated apps to take out of the workspace; the workspace and its other apps stay",
      },
      deleteBranches: {
        type: "boolean",
        alias: "d",
        description: "Delete branches with the same name in the removed apps",
        default: false,
      },
      force: {
        type: "boolean",
        alias: "f",
        description:
          "Force delete unmerged branches (with -d); with --apps, also remove worktrees with uncommitted changes or a detached HEAD",
        default: false,
      },
      ...hubArgs,
    },
    async run({ args }) {
      const appsArg = args.apps as string | undefined;
      intro(appsArg !== undefined ? `Removing apps from workspace` : `Removing workspace`);

      const hub = await resolveHub(args, fs);

      if (!hub) {
        cancel(`Not in a jade hub. Run 'jade init' first.`);
        process.exit(1);
      }

      const name = args.name as string;
      const deleteBranches = args.deleteBranches as boolean;
      const force = args.force as boolean;

      if (name === "main") {
        cancel(`Cannot remove the main workspace`);
        process.exit(1);
      }

      const worktreeDirPath = getWorkspacePath(hub, name);

      if (!await fs.pathExists(worktreeDirPath)) {
        cancel(`Workspace '${name}' not found`);
        process.exit(1);
      }

      if (appsArg !== undefined) {
        try {
          await removeApps(git, fs, hub, name, appsArg, deleteBranches, force);
        } catch (error) {
          cancel(`Failed to remove apps: ${error}`);
          process.exit(1);
        }
        return;
      }

      try {
        const bareRepos = await listBareRepos(hub, fs);
        const barePath = getBarePath(hub);
        const s = spinner();
        s.start(`Removing workspace '${name}'`);

        for (const appName of bareRepos) {
          const bareRepoPath = resolve(barePath, appName);
          const appWorktreePath = resolve(worktreeDirPath, appName);

          if (await fs.pathExists(appWorktreePath)) {
            try {
              await git.worktreeRemove(bareRepoPath, appWorktreePath);
              s.message(`Removed ${appName}`);
            } catch (error) {
              log.warn(`Could not remove ${appName}: ${error}`);
            }
          }
        }

        await fs.remove(worktreeDirPath);
        s.stop(`Removed directory workspace/${name}/`);

        if (deleteBranches) {
          await deleteWorkspaceBranches(git, fs, hub, name, bareRepos, force);
        }

        outro(`Workspace '${name}' removed!`);
      } catch (error) {
        cancel(`Failed to remove workspace: ${error}`);
        process.exit(1);
      }
    },
  });
}

export const removeCommand = makeWorkspaceRemoveCommand();
