import { defineCommand } from "citty";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { requireHub } from "../core/require-hub.ts";
import { CommandFailed } from "../runtime/errors.ts";
import { attempt, attemptOrDie, orDieWithCause } from "../runtime/instrument.ts";
import { effectCommand, runCommand } from "../runtime/runtime.ts";
import { Config, CurrentDirectory, Files, Git, Worktrees } from "../runtime/services.ts";
import { realpath } from "fs/promises";
import { resolve } from "path";
import { intro, outro, log, spinner } from "../adapters/ui.ts";
import { currentHubWorkspace, getBarePath, listBareRepos, listWorktreeDirs } from "../core/layout.ts";
import { isManagedWorktreePath } from "../core/navigation.ts";
import { removeAppFromConfig } from "../core/config.ts";
import type { GitBackend } from "../adapters/git-backend.ts";
import type { FileSystemBackend } from "../adapters/fs-backend.ts";
import type { WorktreeLister } from "../adapters/git-worktrees.ts";
import type { ConfigBackend } from "../core/config-backend.ts";
import { hubArgs } from "../core/hub.ts";

export const REMOVE_APP_CHANGING =
  "warn jade remove <app> removes the app from the whole hub today. At 1.0, run inside a workspace, " +
  "it will remove the app from that workspace only; removing it from the hub will need --hub or the hub root.\n";

/** Every worktree of an app, detached ones included (GitBackend.worktreeList leaves those out) */
const listAppWorktrees = Effect.fn("jade.remove.worktrees")(function* (bareRepoPath: string) {
  const git = yield* Git;
  const { lister } = yield* Worktrees;
  const paths = new Set((yield* git.worktreeList(bareRepoPath)).map((wt) => wt.path));
  for (const wt of yield* attempt("listWorktrees", () => lister(bareRepoPath))) {
    if (!wt.bare && !wt.prunable) paths.add(wt.path);
  }
  return [...paths];
});

/**
 * What would be lost by deleting an app's bare repo and worktrees: no remote
 * at all, local branches with commits origin doesn't have (as of the last
 * fetch), worktrees with uncommitted changes, and worktrees made by hand,
 * which jade otherwise never removes.
 */
const findUnsavedWork = Effect.fn("jade.remove.check")(function* (hub: string, appName: string, bareRepoPath: string) {
  const git = yield* Git;
  const risks: string[] = [];
  if (!(yield* orDieWithCause(git.hasOrigin(bareRepoPath)))) {
    risks.push(`never published: .bare/ is the only copy (see 'jade publish')`);
  } else {
    const unpushed = yield* orDieWithCause(git.unpushedBranches(bareRepoPath));
    if (unpushed.length > 0) risks.push(`unpushed commits on: ${unpushed.join(", ")}`);
  }
  const { backend: fs } = yield* Files;
  const workspaces = yield* attemptOrDie("listWorktreeDirs", () => listWorktreeDirs(hub, fs));
  const hubSpellings = [hub, yield* Effect.promise(() => realpath(hub).catch(() => hub))];
  for (const path of yield* orDieWithCause(listAppWorktrees(bareRepoPath))) {
    if (!isManagedWorktreePath(hubSpellings, appName, path, workspaces)) {
      risks.push(`a worktree made outside jade's layout: ${path}`);
    }
    const st = yield* Effect.result(git.status(path));
    // A worktree git can't read is reported by `jade status`; don't block on it.
    if (Result.isFailure(st)) continue;
    if (st.success.staged + st.success.unstaged + st.success.untracked > 0) {
      risks.push(`uncommitted changes in ${path}`);
    }
  }
  return risks;
});

export interface RemoveArgs {
  name: string;
  force?: boolean;
  hub?: unknown;
  workspace?: unknown;
}

const removeEffect = Effect.fn("jade.remove")(function* (args: RemoveArgs) {
  const hub = yield* requireHub(args);
  const git = yield* Git;
  const files = yield* Files;
  const config = yield* Config;

  // Phase 1 of the verb rename: behaviour is unchanged, but say what changes. Stderr, so stdout stays clean.
  // Naming the hub explicitly already means what it will mean at 1.0.
  const cwd = yield* CurrentDirectory;
  const current = yield* attemptOrDie("currentHubWorkspace", () => currentHubWorkspace(hub, cwd, files.backend));
  if (current && current !== "main" && !args.hub && !args.workspace) process.stderr.write(REMOVE_APP_CHANGING);

  const appName = args.name;
  const barePath = getBarePath(hub);
  const bareRepoPath = resolve(barePath, appName);

  const bareRepos = yield* attemptOrDie("listBareRepos", () => listBareRepos(hub, files.backend));
  if (!bareRepos.includes(appName)) {
    const hint = bareRepos.length > 0 ? `\nAvailable apps: ${bareRepos.join(", ")}` : "";
    return yield* new CommandFailed({ message: `App '${appName}' not found in .bare/${hint}` });
  }

  // Removing deletes the bare repo and force-removes every worktree, so
  // anything not on a remote is gone for good. Check before touching it.
  if (!args.force) {
    const risks = yield* findUnsavedWork(hub, appName, bareRepoPath);
    if (risks.length > 0) {
      return yield* new CommandFailed({
        message:
          `Not removing '${appName}': that would delete work jade can't bring back.\n` +
          risks.map((r) => `  - ${r}`).join("\n") +
          `\n  Push or commit what you need, or re-run with --force to delete it anyway.`,
      });
    }
  }

  const s = spinner();
  yield* Effect.gen(function* () {
    s.start(`Removing ${appName}`);

    for (const path of yield* listAppWorktrees(bareRepoPath)) {
      // Already checked above (or overridden with --force): remove it whatever its state.
      const removed = yield* Effect.result(git.worktreeRemove(bareRepoPath, path, { force: true }));
      if (Result.isSuccess(removed)) s.message(`Cleaned up ${path}`);
      else log.warn(`Could not clean up ${path}: ${removed.failure.cause}`);
    }

    // The repo and its jade.json entry go together, or not at all on Ctrl-C.
    yield* Effect.uninterruptible(
      Effect.gen(function* () {
        yield* git.removeBareRepo(bareRepoPath);
        s.stop(`Removed bare repository from .bare/${appName}`);

        yield* attempt("removeAppFromConfig", () => removeAppFromConfig(config.backend, hub, appName));
        log.success(`Updated jade.json config`);
      })
    );

    outro(`Successfully removed ${appName}!`);
  }).pipe(
    Effect.catchTag("BackendError", (e) =>
      Effect.fail(new CommandFailed({ message: `Failed to remove repository: ${e.cause}` }))
    ),
    Effect.onInterrupt(() => Effect.sync(() => s.stop(`Stopped removing ${appName}`)))
  );
});

export function makeRemoveCommand(
  git?: GitBackend,
  fs?: FileSystemBackend,
  config?: ConfigBackend,
  listWorktrees?: WorktreeLister
) {
  return effectCommand(
    defineCommand({
      meta: {
        name: "remove",
        description: "Remove a repository from the workspace",
      },
      args: {
        name: {
          type: "positional",
          description: "App name to remove",
          required: true,
        },
        force: {
          type: "boolean",
          alias: "f",
          description: "Remove even if it holds work that exists nowhere else",
          default: false,
        },
        ...hubArgs,
      },
      async run({ args }) {
        intro(`Removing repository from workspace`);
        await runCommand(removeEffect({ ...args, name: args.name as string, force: Boolean(args.force) }), {
          name: "remove",
          backends: { git, fs, config, listWorktrees },
        });
      },
    })
  );
}

export default makeRemoveCommand();
