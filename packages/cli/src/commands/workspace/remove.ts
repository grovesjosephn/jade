import { defineCommand } from "citty";
import { resolve } from "path";
import { intro, outro, cancel, log, spinner } from "../../adapters/ui.ts";
import { getBarePath, getWorkspacePath, listBareRepos, listWorktreeDirs } from "../../core/layout.ts";
import { type GitBackend, realGitBackend } from "../../adapters/git-backend.ts";
import { GitError } from "../../adapters/git-process.ts";
import { type FileSystemBackend, realFileSystemBackend } from "../../adapters/fs-backend.ts";
import { type GitDiscoveryBackend, realGitDiscoveryBackend } from "../../adapters/git-discovery.ts";
import { type PreHubContext, resolveLocation } from "../../core/context.ts";
import { hubArgs } from "../../core/hub.ts";
import { clearWorkspaceDirectory } from "../../core/workspace-meta.ts";
import { findStandaloneWorkspaceToRemove } from "../../core/workspace-standalone.ts";

/** The first line of git's complaint, or the error's message */
function errorReason(error: unknown): string {
  if (error instanceof GitError) return error.stderr.trim().split("\n")[0] ?? "";
  return error instanceof Error ? error.message : String(error);
}

/**
 * One line per app worktree that has uncommitted changes (staged, unstaged or
 * untracked), or whose state git can't read.
 */
async function findUncommittedWork(git: GitBackend, apps: { name: string; path: string }[]): Promise<string[]> {
  const unsafe: string[] = [];
  for (const { name: appName, path } of apps) {
    try {
      const st = await git.status(path);
      const parts = [
        st.staged > 0 ? `${st.staged} staged` : null,
        st.unstaged > 0 ? `${st.unstaged} unstaged` : null,
        st.untracked > 0 ? `${st.untracked} untracked` : null,
      ].filter(Boolean);
      if (parts.length > 0) unsafe.push(`${appName}: ${parts.join(", ")}`);
    } catch (error) {
      unsafe.push(`${appName}: couldn't read its state (${errorReason(error)})`);
    }
  }
  return unsafe;
}

/** The refusal for uncommitted work, shared by the hub and pre-hub paths */
function refuseUncommitted(name: string, unsafe: string[]): never {
  cancel(
    `Not removing workspace '${name}': uncommitted changes would be lost.\n` +
      unsafe.map((u) => `  - ${u}`).join("\n") +
      `\n  Commit, stash or discard them, or re-run with --force to remove anyway.`
  );
  process.exit(1);
}

/**
 * Delete each app's branch in the repo that owns it, safely unless `force`.
 * An unpublished repo has no other copy of the branch, so -f there falls back
 * to a safe delete. `cwd` is where `git branch -d` runs for the app.
 */
async function deleteAppBranches(
  git: GitBackend,
  apps: { name: string; repo: string; cwd: string; branch: string }[],
  force: boolean,
  manualHint: (app: string, branch: string) => string
): Promise<void> {
  const branchSpinner = spinner();
  const label = [...new Set(apps.map((a) => a.branch))].join("', '");
  branchSpinner.start(`Deleting branch '${label}'`);
  const deleted: string[] = [];
  const skipped: string[] = [];
  const notForced: string[] = [];
  const failed: string[] = [];

  // Only apps that have the branch locally; the rest have nothing to delete.
  const withBranch: typeof apps = [];
  for (const app of apps) {
    if (await git.hasLocalBranch(app.repo, app.branch)) withBranch.push(app);
  }

  for (const app of withBranch) {
    const unpublished = force && !(await git.hasOrigin(app.repo));
    try {
      await git.deleteBranch(app.cwd, app.branch, force && !unpublished);
      deleted.push(app.name);
    } catch (error) {
      const reason = errorReason(error);
      if (/not fully merged/.test(reason)) (unpublished ? notForced : skipped).push(app.name);
      else failed.push(`${app.name} (${reason.replace(/^error:\s*/, "")})`);
    }
  }

  branchSpinner.stop(withBranch.length > 0 ? `Branch deletion complete` : `No app has a local branch '${label}'`);

  if (deleted.length > 0) log.success(`Deleted branch '${label}' in: ${deleted.join(", ")}`);
  if (skipped.length > 0) {
    log.warn(`Skipped (unmerged changes): ${skipped.join(", ")}` + (!force ? `\n  Use -f to force delete` : ""));
  }
  if (failed.length > 0) log.warn(`Could not delete branch '${label}' in: ${failed.join(", ")}`);
  if (notForced.length > 0) {
    const first = withBranch.find((a) => a.name === notForced[0])!;
    log.warn(
      `Kept, unmerged and never published (no other copy): ${notForced.join(", ")}\n` +
        `  Delete by hand if you're sure: ${manualHint(first.name, first.branch)}`
    );
  }
}

/**
 * `jade workspace remove <name>` before the hub. Only a directory carrying
 * jade's standalone marker is removed, under the same rules as in a hub:
 * every worktree checked for uncommitted work first, each removed without
 * --force unless asked, a stop at the first failure, then the marker, then
 * the directory only if nothing else is in it. Branches stay in the home
 * clones unless --delete-branches.
 */
async function removeStandalone(
  context: PreHubContext,
  name: string,
  opts: { force: boolean; deleteBranches: boolean },
  git: GitBackend,
  fs: FileSystemBackend
): Promise<void> {
  const found = await findStandaloneWorkspaceToRemove(context, name, fs);
  if (!found.ok) {
    cancel(found.reason);
    process.exit(1);
  }
  const { workspace } = found;
  const present = [];
  for (const app of workspace.apps) {
    if (!(await fs.pathExists(app.path))) continue;
    if (!app.home) {
      cancel(
        `Not removing workspace '${name}': ${app.path} isn't a worktree of a clone jade can see, ` +
          `so jade won't delete it. Move it away, then run this again.`
      );
      process.exit(1);
    }
    present.push({ ...app, home: app.home });
  }

  if (!opts.force) {
    const unsafe = await findUncommittedWork(git, present);
    if (unsafe.length > 0) refuseUncommitted(name, unsafe);
  }

  const s = spinner();
  s.start(`Removing workspace '${name}'`);
  const removed: string[] = [];
  for (const app of present) {
    try {
      await git.worktreeRemove(app.home, app.path, { force: opts.force });
      removed.push(app.name);
      s.message(`Removed ${app.name}`);
    } catch (error) {
      s.stop(`Stopped removing workspace '${name}'`);
      cancel(
        `Could not remove the ${app.name} worktree: ${errorReason(error)}\n` +
          (removed.length > 0 ? `  Already removed: ${removed.join(", ")}\n` : "") +
          `  Kept ${workspace.path} and its remaining worktrees` +
          (opts.deleteBranches ? `, and deleted no branches.` : `.`)
      );
      process.exit(1);
    }
  }

  let leftover: string[];
  try {
    leftover = await clearWorkspaceDirectory(workspace.path, fs);
  } catch (error) {
    s.stop(`Removed the worktrees of workspace '${name}'`);
    cancel(`Could not remove ${workspace.path}: ${errorReason(error)}`);
    process.exit(1);
  }
  if (leftover.length === 0) {
    s.stop(`Removed ${workspace.path}`);
  } else {
    s.stop(`Removed the worktrees of workspace '${name}'`);
    log.warn(
      `Kept ${workspace.path}: it still holds ${leftover.join(", ")}\n` +
        `  Move what you need, then delete the directory yourself.`
    );
  }

  if (opts.deleteBranches) {
    // Never a home's default branch, even when the marker records it (`jade new main`
    // checks out the existing branch rather than making one).
    const isDefault = (a: (typeof workspace.apps)[number]) =>
      context.homes.some((h) => h.path === a.home && h.defaultBranch === a.branch);
    const kept = workspace.apps.filter((a) => a.home && isDefault(a));
    if (kept.length > 0) {
      log.warn(`Kept ${kept.map((a) => `${a.name}'s '${a.branch}'`).join(", ")}: it's the clone's default branch`);
    }
    await deleteAppBranches(
      git,
      workspace.apps
        .filter((a) => a.home && !isDefault(a))
        .map((a) => ({ name: a.name, repo: a.home!, cwd: a.home!, branch: a.branch })),
      opts.force,
      (app, branch) => `git -C ${workspace.apps.find((a) => a.name === app)?.home} branch -D ${branch}`
    );
  } else {
    log.info(`Branches stay in the home clone${workspace.apps.length > 1 ? "s" : ""}; --delete-branches removes them.`);
  }

  outro(leftover.length === 0 ? `Workspace '${name}' removed!` : `Workspace '${name}' removed; its directory was kept`);
}

export function makeWorkspaceRemoveCommand(
  git: GitBackend = realGitBackend,
  fs: FileSystemBackend = realFileSystemBackend,
  discovery: GitDiscoveryBackend = realGitDiscoveryBackend,
  cwd?: string
) {
  return defineCommand({
    meta: {
      name: "remove",
      description: "Remove a workspace",
    },
    args: {
      name: {
        type: "positional",
        description: "Workspace name to remove",
        required: true,
      },
      deleteBranches: {
        type: "boolean",
        alias: "d",
        description: "Delete branches with the same name in all apps",
        default: false,
      },
      force: {
        type: "boolean",
        alias: "f",
        description:
          "Remove worktrees even with uncommitted changes, and force-delete unmerged branches (with --delete-branches)",
        default: false,
      },
      ...hubArgs,
    },
    async run({ args }) {
      intro(`Removing workspace`);

      const name = args.name as string;
      const deleteBranches = args.deleteBranches as boolean;
      const force = args.force === true;

      const location = await resolveLocation(args, { fs, git: discovery, cwd: cwd ?? process.cwd() });
      if (location.stage === "none") {
        cancel(`Not in a jade hub, a git clone, or a folder of clones.`);
        process.exit(1);
      }
      if (location.stage !== "hub") {
        return removeStandalone(location, name, { force, deleteBranches }, git, fs);
      }
      const hub = location.hub;

      if (name === "main") {
        cancel(`Cannot remove the main workspace`);
        process.exit(1);
      }

      // The name becomes a path that is removed, so it must be a workspace that exists:
      // '..' would resolve to the hub itself and an absolute path to anywhere.
      if (!(await listWorktreeDirs(hub, fs)).includes(name)) {
        cancel(`Workspace '${name}' not found. See 'jade workspace list'.`);
        process.exit(1);
      }

      const worktreeDirPath = getWorkspacePath(hub, name);

      if (!await fs.pathExists(worktreeDirPath)) {
        cancel(`Workspace '${name}' not found`);
        process.exit(1);
      }

      const bareRepos = await listBareRepos(hub, fs);
      const barePath = getBarePath(hub);
      const present: string[] = [];
      for (const appName of bareRepos) {
        if (await fs.pathExists(resolve(worktreeDirPath, appName))) present.push(appName);
      }

      // Check every worktree before touching any, so a refusal leaves the workspace whole.
      if (!force) {
        const unsafe = await findUncommittedWork(
          git,
          present.map((appName) => ({ name: appName, path: resolve(worktreeDirPath, appName) }))
        );
        if (unsafe.length > 0) refuseUncommitted(name, unsafe);
      }

      const s = spinner();
      s.start(`Removing workspace '${name}'`);
      const removed: string[] = [];
      let failure: { app: string; reason: string } | null = null;

      for (const appName of present) {
        try {
          await git.worktreeRemove(resolve(barePath, appName), resolve(worktreeDirPath, appName), { force });
          removed.push(appName);
          s.message(`Removed ${appName}`);
        } catch (error) {
          failure = { app: appName, reason: errorReason(error) };
          break;
        }
      }

      if (failure) {
        s.stop(`Stopped removing workspace '${name}'`);
        cancel(
          `Could not remove the ${failure.app} worktree: ${failure.reason}\n` +
            (removed.length > 0 ? `  Already removed: ${removed.join(", ")}\n` : "") +
            `  Kept workspace/${name}/ and its remaining worktrees` +
            (deleteBranches ? `, and deleted no branches.` : `.`)
        );
        process.exit(1);
      }

      // Only jade's own file and junk go by name; anything else left behind is the user's.
      let leftover: string[];
      try {
        leftover = await clearWorkspaceDirectory(worktreeDirPath, fs);
      } catch (error) {
        s.stop(`Removed the worktrees of workspace '${name}'`);
        cancel(`Could not remove workspace/${name}/: ${errorReason(error)}`);
        process.exit(1);
      }
      if (leftover.length === 0) {
        s.stop(`Removed directory workspace/${name}/`);
      } else {
        s.stop(`Removed the worktrees of workspace '${name}'`);
        log.warn(
          `Kept workspace/${name}/: it still holds ${leftover.join(", ")}\n` +
            `  Move what you need, then delete the directory yourself.`
        );
      }

      try {
        if (deleteBranches) {
          const branchSpinner = spinner();
          branchSpinner.start(`Deleting branch '${name}' in all apps`);
          const deleted: string[] = [];
          const skipped: string[] = [];
          const notForced: string[] = [];
          const failed: string[] = [];

          // Only apps that have the branch locally; the rest have nothing to delete.
          const withBranch: string[] = [];
          for (const appName of bareRepos) {
            if (await git.hasLocalBranch(resolve(barePath, appName), name)) withBranch.push(appName);
          }

          for (const appName of withBranch) {
            const mainAppPath = resolve(hub, "main", appName);
            if (await fs.pathExists(mainAppPath)) {
              // An unpublished app has no other copy of the branch, so -f would
              // destroy unmerged work outright. Fall back to a safe delete there.
              const unpublished = force && !(await git.hasOrigin(resolve(barePath, appName)));
              try {
                await git.deleteBranch(mainAppPath, name, force && !unpublished);
                deleted.push(appName);
              } catch (error) {
                const reason = errorReason(error);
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

        outro(leftover.length === 0 ? `Workspace '${name}' removed!` : `Workspace '${name}' removed; its directory was kept`);
      } catch (error) {
        cancel(`Failed to remove workspace: ${error}`);
        process.exit(1);
      }
    },
  });
}

export const removeCommand = makeWorkspaceRemoveCommand();
