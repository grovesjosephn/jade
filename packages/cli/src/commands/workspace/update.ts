import { defineCommand } from "citty";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { requireHub, requireWorkspace } from "../../core/require-hub.ts";
import { errorMessage } from "../../runtime/errors.ts";
import { mapCallError } from "../../runtime/instrument.ts";
import { effectCommand, runCommand } from "../../runtime/runtime.ts";
import { Config, Files, Git, core } from "../../runtime/services.ts";
import { resolve } from "path";
import { intro, outro, log, spinner } from "../../adapters/ui.ts";
import { getBarePath, getWorkspacePath } from "../../core/layout.ts";
import { listBareRepos } from "../../core/hub-scan.ts";
import type { GitBackend } from "../../adapters/git/backend.ts";
import type { FileSystemBackend } from "../../adapters/fs-backend.ts";
import { getAppDefaultBranch } from "../../core/config.ts";
import type { ConfigBackend } from "../../core/config-backend.ts";
import { hubArgs } from "../../core/hub.ts";
import { withWork } from "../../runtime/run-context.ts";

/** Say which step of an app's update failed, and git's reason */
const failedStep = (reason: string) => mapCallError((thrown) => ({ reason, error: errorMessage(thrown) }));

export const workspaceUpdateEffect = Effect.fn("jade.workspace.update")(function* (args: {
  group?: string;
  hub?: unknown;
  workspace?: unknown;
}) {
  const hub = yield* requireHub(args);
  const git = yield* Git;
  const files = yield* Files;
  const config = yield* Config;

  const workspace = yield* requireWorkspace(hub, args.group, "Name one: jade workspace update <workspace>.");
  const workspacePath = getWorkspacePath(hub, workspace);
  const barePath = getBarePath(hub);
  const bareRepos = yield* core("listBareRepos", (b) => listBareRepos(hub, b.fs));
  const jadeConfig = yield* config.readConfig(hub);

  intro(`Updating workspace '${workspace}'`);

  const merged: string[] = [];
  const upToDate: string[] = [];
  const localOnly: string[] = [];
  const failed: string[] = [];
  const s = spinner();

  for (const appName of bareRepos) {
    const appWorktreePath = resolve(workspacePath, appName);
    if (!(yield* files.pathExists(appWorktreePath))) continue;

    s.start(`Updating ${appName}`);
    const outcome = yield* Effect.result(
      Effect.gen(function* () {
        const bareRepoPath = resolve(barePath, appName);
        if (!(yield* git.hasOrigin(bareRepoPath).pipe(failedStep("origin inspection failed")))) {
          localOnly.push(appName);
          s.stop(`${appName}: local only, nothing to merge from`);
          return;
        }
        const defaultBranch =
          getAppDefaultBranch(jadeConfig, appName) ??
          (yield* git.getDefaultBranch(bareRepoPath).pipe(failedStep("default branch lookup failed")));

        yield* git.fetch(bareRepoPath).pipe(failedStep("fetch failed"));
        // Let a started merge finish rather than leave a half-merged worktree.
        const result = yield* Effect.uninterruptible(git.mergeBranch(appWorktreePath, defaultBranch)).pipe(
          failedStep(`merge failed — resolve manually in ${appWorktreePath}`)
        );

        if (result === "up-to-date") {
          upToDate.push(appName);
          s.stop(`${appName}: already up to date`);
        } else {
          merged.push(appName);
          s.stop(`${appName}: merged latest ${defaultBranch}`);
        }
      }).pipe(withWork({ workspace, app: appName }))
    );
    if (Result.isFailure(outcome)) {
      const { reason, error } = outcome.failure;
      s.stop(`${appName}: failed`);
      log.warn(`${appName}: ${reason}\n  ${error}`);
      failed.push(appName);
    }
  }

  if (merged.length === 0 && upToDate.length === 0 && failed.length === 0 && localOnly.length === 0) {
    log.warn(`No apps found in '${workspace}'.`);
  } else {
    if (merged.length > 0) log.success(`Merged: ${merged.join(", ")}`);
    if (upToDate.length > 0) log.info(`Already up to date: ${upToDate.join(", ")}`);
    if (localOnly.length > 0) log.info(`Skipped, not published yet: ${localOnly.join(", ")}`);
    if (failed.length > 0) log.warn(`Failed: ${failed.join(", ")}`);
  }

  outro(`Done`);
});

export function makeWorkspaceUpdateCommand(git?: GitBackend, fs?: FileSystemBackend, config?: ConfigBackend) {
  return effectCommand(
    defineCommand({
      meta: {
        name: "update",
        description: "Merge each app's latest default-branch changes into a workspace",
      },
      args: {
        group: {
          type: "positional",
          description: "Workspace to update (defaults to current workspace, or 'main')",
          required: false,
        },
        ...hubArgs,
      },
      async run({ args }) {
        await runCommand(workspaceUpdateEffect({ ...args, group: args.group as string | undefined }), {
          name: "workspace update",
          backends: { git, fs, config },
        });
      },
    })
  );
}

export const updateCommand = makeWorkspaceUpdateCommand();
