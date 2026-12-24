import { defineCommand } from "citty";
import { basename, dirname, resolve } from "path";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { intro, outro, log, spinner } from "../../adapters/ui.ts";
import { directCheckoutProblem, listBareRepos, listWorktreeDirs } from "../../core/hub-scan.ts";
import { getBarePath, getWorkspacePath } from "../../core/layout.ts";
import type { GitBackend } from "../../adapters/git/backend.ts";
import { GitError } from "../../adapters/git/process.ts";
import type { FileSystemBackend } from "../../adapters/fs-backend.ts";
import type { GitDiscoveryBackend } from "../../adapters/git/discovery.ts";
import { CommandFailed, HubNotFound } from "../../runtime/errors.ts";
import { callResult, mapCallError } from "../../runtime/instrument.ts";
import { effectCommand, runCommand } from "../../runtime/runtime.ts";
import { CurrentDirectory, Files, Git, core } from "../../runtime/services.ts";
import { type PreHubContext, type StandaloneWorkspace, resolveLocation } from "../../core/context.ts";
import { hubArgs } from "../../core/hub.ts";
import { clearWorkspaceDirectory } from "../../core/workspace-meta.ts";
import { findStandaloneWorkspaceToRemove } from "../../core/workspace-standalone.ts";
import { spanNames, withWork } from "../../runtime/run-context.ts";

/** The first line of git's complaint, or the error's message */
function errorReason(error: unknown): string {
  if (error instanceof GitError) return error.stderr.trim().split("\n")[0] ?? "";
  return error instanceof Error ? error.message : String(error);
}

/**
 * One line per app worktree that has uncommitted changes (staged, unstaged or
 * untracked), or whose state git can't read.
 */
const findUncommittedWork = Effect.fn("jade.workspace.remove.check")(function* (
  apps: { name: string; path: string }[]
) {
  const git = yield* Git;
  const unsafe: string[] = [];
  for (const { name: appName, path } of apps) {
    const st = yield* callResult(git.status(path).pipe(withWork({ app: appName })));
    if (Result.isFailure(st)) {
      unsafe.push(`${appName}: couldn't read its state (${errorReason(st.failure)})`);
      continue;
    }
    const parts = [
      st.success.staged > 0 ? `${st.success.staged} staged` : null,
      st.success.unstaged > 0 ? `${st.success.unstaged} unstaged` : null,
      st.success.untracked > 0 ? `${st.success.untracked} untracked` : null,
    ].filter(Boolean);
    if (parts.length > 0) unsafe.push(`${appName}: ${parts.join(", ")}`);
  }
  return unsafe;
});

/** The refusal for uncommitted work, shared by the hub and pre-hub paths */
function refuseUncommitted(name: string, unsafe: string[]): CommandFailed {
  return new CommandFailed({
    message:
      `Not removing workspace '${name}': uncommitted changes would be lost.\n` +
      unsafe.map((u) => `  - ${u}`).join("\n") +
      `\n  Commit, stash or discard them, or re-run with --force to remove anyway.`,
  });
}

/**
 * Remove each app's worktree in order, stopping at the first failure. On
 * failure or interruption (Ctrl-C) the spinner is stopped and the user told
 * which worktrees are already gone and that the rest, and every branch, were
 * kept: nothing past the failed one is touched.
 */
const removeWorktrees = Effect.fn("jade.workspace.remove.worktrees")(function* (
  name: string,
  apps: { name: string; repo: string; path: string }[],
  opts: { force: boolean; deleteBranches: boolean },
  keptLabel: string
) {
  const git = yield* Git;
  const files = yield* Files;
  const s = spinner();
  s.start(`Removing workspace '${name}'`);
  const removed: string[] = [];
  const kept = `  Kept ${keptLabel} and its remaining worktrees` + (opts.deleteBranches ? `, and deleted no branches.` : `.`);
  // Git can remove the worktree before failing or being interrupted. If the
  // recheck fails, report only confirmed removals and keep the original error.
  const alreadyRemoved = (app: { name: string; path: string }) => Effect.gen(function* () {
    const entries = yield* callResult(files.listEntries(dirname(app.path)).pipe(withWork({ app: app.name })));
    const gone = Result.isSuccess(entries) && !entries.success.includes(basename(app.path)) ? [...removed, app.name] : removed;
    return gone.length > 0 ? `  Already removed: ${gone.join(", ")}\n` : "";
  });

  for (const app of apps) {
    const result = yield* callResult(
      git.worktreeRemove(app.repo, app.path, { force: opts.force }).pipe(
        withWork({ app: app.name }),
        Effect.onInterrupt(() =>
          Effect.gen(function* () {
            s.stop(`Stopped removing workspace '${name}'`);
            log.warn(`Interrupted while removing the ${app.name} worktree.\n${yield* alreadyRemoved(app)}${kept}`);
          })
        )
      )
    );
    if (Result.isFailure(result)) {
      s.stop(`Stopped removing workspace '${name}'`);
      return yield* new CommandFailed({
        message: `Could not remove the ${app.name} worktree: ${errorReason(result.failure)}\n` + (yield* alreadyRemoved(app)) + kept,
      });
    }
    removed.push(app.name);
    s.message(`Removed ${app.name}`);
  }
  return s;
});

/**
 * Delete each app's branch in the repo that owns it, safely unless `force`.
 * An unpublished repo has no other copy of the branch, so -f there falls back
 * to a safe delete. `cwd` is where `git branch -d` runs for the app.
 */
const deleteAppBranches = Effect.fn("jade.workspace.remove.branches")(function* <
  App extends { name: string; repo: string; cwd: string; branch: string },
>(
  apps: App[],
  force: boolean,
  manualHint: (app: string, branch: string) => string,
  startLabel?: string,
  /** Apps with the branch that git can run in; the others are left alone */
  canDelete: (app: App) => boolean = () => true
) {
  const git = yield* Git;
  const branchSpinner = spinner();
  const label = [...new Set(apps.map((a) => a.branch))].join("', '");
  branchSpinner.start(startLabel ?? `Deleting branch '${label}'`);
  const deleted: string[] = [];
  const skipped: string[] = [];
  const notForced: string[] = [];
  const failed: string[] = [];

  // Only apps that have the branch locally; the rest have nothing to delete.
  const withBranch: typeof apps = [];
  for (const app of apps) {
    if (yield* git.hasLocalBranch(app.repo, app.branch).pipe(withWork({ app: app.name }))) withBranch.push(app);
  }

  for (const app of withBranch) {
    if (!canDelete(app)) continue;
    // An unpublished app has no other copy of the branch, so -f would
    // destroy unmerged work outright. Fall back to a safe delete there.
    const unpublished = force && !(yield* git.hasOrigin(app.repo).pipe(withWork({ app: app.name })));
    const result = yield* callResult(
      git.deleteBranch(app.cwd, app.branch, force && !unpublished).pipe(withWork({ app: app.name }))
    );
    if (Result.isSuccess(result)) {
      deleted.push(app.name);
      continue;
    }
    const reason = errorReason(result.failure);
    if (/not fully merged/.test(reason)) (unpublished ? notForced : skipped).push(app.name);
    else failed.push(`${app.name} (${reason.replace(/^error:\s*/, "")})`);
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
});

/**
 * Remove jade's own file and junk from the workspace directory, then the
 * directory if nothing else is in it. Returns what was left behind.
 */
const clearDirectory = Effect.fn("jade.workspace.remove.directory")(function* (
  name: string,
  path: string,
  label: string,
  s: ReturnType<typeof spinner>
) {
  const leftover = yield* core("clearWorkspaceDirectory", (b) => clearWorkspaceDirectory(path, b.fs)).pipe(
    mapCallError((error) => {
      s.stop(`Removed the worktrees of workspace '${name}'`);
      return new CommandFailed({ message: `Could not remove ${label}: ${errorReason(error)}` });
    })
  );
  if (leftover.length === 0) {
    s.stop(`Removed ${label === path ? path : `directory ${label}`}`);
  } else {
    s.stop(`Removed the worktrees of workspace '${name}'`);
    log.warn(`Kept ${label}: it still holds ${leftover.join(", ")}\n` + `  Move what you need, then delete the directory yourself.`);
  }
  return leftover;
});

/**
 * `jade workspace remove <name>` before the hub. Only a directory carrying
 * jade's standalone marker is removed, under the same rules as in a hub:
 * every worktree checked for uncommitted work first, each removed without
 * --force unless asked, a stop at the first failure, then the marker, then
 * the directory only if nothing else is in it. Branches stay in the home
 * clones unless --delete-branches.
 */
const removeStandalone = Effect.fn("jade.workspace.remove.standalone")(function* (
  context: PreHubContext,
  name: string,
  opts: { force: boolean; deleteBranches: boolean }
) {
  const found = yield* core("findStandaloneWorkspaceToRemove", (b) => findStandaloneWorkspaceToRemove(context, name, b.fs));
  if (!found.ok) return yield* new CommandFailed({ message: found.reason });
  yield* Effect.annotateCurrentSpan(spanNames({ workspace: name }));
  yield* removeFoundStandalone(context, found.workspace, name, opts).pipe(withWork({ workspace: name }));
});

const removeFoundStandalone = Effect.fnUntraced(function* (
  context: PreHubContext,
  workspace: StandaloneWorkspace,
  name: string,
  opts: { force: boolean; deleteBranches: boolean }
) {
  const files = yield* Files;
  const present = [];
  for (const app of workspace.apps) {
    if (!(yield* files.pathExists(app.path))) continue;
    if (!app.home) {
      return yield* new CommandFailed({
        message:
          `Not removing workspace '${name}': ${app.path} isn't a worktree of a clone jade can see, ` +
          `so jade won't delete it. Move it away, then run this again.`,
      });
    }
    present.push({ ...app, home: app.home });
  }

  if (!opts.force) {
    const unsafe = yield* findUncommittedWork(present);
    if (unsafe.length > 0) return yield* refuseUncommitted(name, unsafe);
  }

  const s = yield* removeWorktrees(
    name,
    present.map((a) => ({ name: a.name, repo: a.home, path: a.path })),
    opts,
    workspace.path
  );
  const leftover = yield* clearDirectory(name, workspace.path, workspace.path, s);

  if (opts.deleteBranches) {
    // Never a home's default branch, even when the marker records it (`jade new main`
    // checks out the existing branch rather than making one).
    const isDefault = (a: (typeof workspace.apps)[number]) =>
      context.homes.some((h) => h.path === a.home && h.defaultBranch === a.branch);
    const kept = workspace.apps.filter((a) => a.home && isDefault(a));
    if (kept.length > 0) {
      log.warn(`Kept ${kept.map((a) => `${a.name}'s '${a.branch}'`).join(", ")}: it's the clone's default branch`);
    }
    yield* deleteAppBranches(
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
});

export interface WorkspaceRemoveArgs {
  name: string;
  deleteBranches?: boolean;
  force?: boolean;
  hub?: unknown;
  workspace?: unknown;
}

/**
 * `jade workspace remove` as an Effect. Every worktree is checked before any
 * is touched, so a refusal (`CommandFailed`) leaves the workspace whole; a
 * failure or Ctrl-C part-way stops there and says what's already gone.
 *
 * @public
 */
export const workspaceRemoveEffect = Effect.fn("jade.workspace.remove")(function* (args: WorkspaceRemoveArgs) {
  const name = args.name;
  const deleteBranches = Boolean(args.deleteBranches);
  const force = args.force === true;
  yield* Effect.annotateCurrentSpan("jade.force", force);

  const cwd = yield* CurrentDirectory;
  const location = yield* core("resolveLocation", (b) => resolveLocation(args, { fs: b.fs, git: b.discovery, cwd }));
  if (location.stage === "none") {
    return yield* new HubNotFound({ message: `Not in a jade hub, a git clone, or a folder of clones.` });
  }
  if (location.stage !== "hub") return yield* removeStandalone(location, name, { force, deleteBranches });
  const hub = location.hub;

  if (name === "main") return yield* new CommandFailed({ message: `Cannot remove the main workspace` });

  // The name becomes a path that is removed, so it must be a workspace that exists:
  // '..' would resolve to the hub itself and an absolute path to anywhere.
  const workspaces = yield* core("listWorktreeDirs", (b) => listWorktreeDirs(hub, b.fs));
  if (!workspaces.includes(name)) {
    return yield* new CommandFailed({ message: `Workspace '${name}' not found. See 'jade workspace list'.` });
  }
  yield* Effect.annotateCurrentSpan(spanNames({ workspace: name }));
  yield* removeFromHub(hub, name, force, deleteBranches).pipe(withWork({ workspace: name }));
});

const removeFromHub = Effect.fnUntraced(function* (hub: string, name: string, force: boolean, deleteBranches: boolean) {
  const files = yield* Files;
  const worktreeDirPath = getWorkspacePath(hub, name);
  const exists = files.pathExists;
  if (!(yield* exists(worktreeDirPath))) return yield* new CommandFailed({ message: `Workspace '${name}' not found` });

  const bareRepos = yield* core("listBareRepos", (b) => listBareRepos(hub, b.fs));
  const barePath = getBarePath(hub);
  const present: string[] = [];
  for (const appName of bareRepos) {
    if (yield* exists(resolve(worktreeDirPath, appName))) present.push(appName);
  }

  // Check every worktree before touching any, so a refusal leaves the workspace whole.
  if (!force) {
    const unsafe = yield* findUncommittedWork(
      present.map((appName) => ({ name: appName, path: resolve(worktreeDirPath, appName) }))
    );
    if (unsafe.length > 0) return yield* refuseUncommitted(name, unsafe);
  }

  const s = yield* removeWorktrees(
    name,
    present.map((appName) => ({
      name: appName,
      repo: resolve(barePath, appName),
      path: resolve(worktreeDirPath, appName),
    })),
    { force, deleteBranches },
    `workspace/${name}/`
  );

  // Only jade's own file and junk go by name; anything else left behind is the user's.
  const leftover = yield* clearDirectory(name, worktreeDirPath, `workspace/${name}/`, s);

  if (deleteBranches) {
    // Branches are deleted from main's worktree; an app without one has nothing to run git in.
    // When main/ is itself a checkout, git run in main/<app> would delete that repo's branch.
    const blocked = yield* core("directCheckoutProblem", (b) => directCheckoutProblem(hub, "main", b.fs));
    if (blocked) log.warn(`Kept every branch: ${blocked}`);
    const apps = [];
    for (const appName of blocked ? [] : bareRepos) {
      const mainAppPath = resolve(hub, "main", appName);
      apps.push({ name: appName, repo: resolve(barePath, appName), cwd: mainAppPath, branch: name, inMain: yield* exists(mainAppPath) });
    }
    yield* deleteAppBranches(
      apps,
      force,
      () => `git -C .bare/<app> branch -D ${name}`,
      `Deleting branch '${name}' in all apps`,
      (app) => app.inMain
    ).pipe(mapCallError((error) => new CommandFailed({ message: `Failed to remove workspace: ${error}` })));
  }

  outro(leftover.length === 0 ? `Workspace '${name}' removed!` : `Workspace '${name}' removed; its directory was kept`);
});

export function makeWorkspaceRemoveCommand(
  git?: GitBackend,
  fs?: FileSystemBackend,
  discovery?: GitDiscoveryBackend,
  cwd?: string
) {
  return effectCommand(
    defineCommand({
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
        await runCommand(
          workspaceRemoveEffect({ ...args, name: args.name as string, force: args.force === true }),
          { name: "workspace remove", backends: { git, fs, discovery, cwd } }
        );
      },
    })
  );
}

export const removeCommand = makeWorkspaceRemoveCommand();
