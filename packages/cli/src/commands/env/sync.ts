import { defineCommand } from "citty";
import * as Effect from "effect/Effect";
import { requireHub } from "../../core/require-hub.ts";
import { CommandFailed } from "../../runtime/errors.ts";
import { effectCommand, runCommand } from "../../runtime/runtime.ts";
import { Files, core } from "../../runtime/services.ts";
import { intro, outro, log, spinner } from "../../adapters/ui.ts";
import { listBareRepos, listWorktreeDirs } from "../../core/hub-scan.ts";
import { getEnvDirPath, syncEnvToWorkspace } from "../../core/env.ts";
import type { FileSystemBackend } from "../../adapters/fs-backend.ts";
import { hubArgs } from "../../core/hub.ts";

const envSyncEffect = Effect.fn("jade.env.sync")(function* (args: { hub?: unknown; workspace?: unknown }) {
  const hub = yield* requireHub(args);
  const files = yield* Files;

  intro(`Syncing env files`);

  const envDir = getEnvDirPath(hub);
  if (!(yield* files.pathExists(envDir))) {
    return yield* new CommandFailed({ message: `No .env/ directory found at ${envDir}` });
  }

  const workspaces = yield* core("listWorktreeDirs", (b) => listWorktreeDirs(hub, b.fs));
  const apps = yield* core("listBareRepos", (b) => listBareRepos(hub, b.fs));

  if (workspaces.length === 0 || apps.length === 0) {
    log.warn(`No worktrees found to sync.`);
    outro(`Done`);
    return;
  }

  const s = spinner();
  s.start(`Copying env files`);

  const allCopied: string[] = [];
  const allSkipped = new Set<string>();

  for (const workspace of workspaces) {
    const result = yield* core("syncEnvToWorkspace", (b) => syncEnvToWorkspace(hub, workspace, apps, b.fs));
    allCopied.push(...result.copied);
    result.skipped.forEach((a) => allSkipped.add(a));
  }

  s.stop(`Sync complete`);

  if (allCopied.length > 0) {
    log.success(`Copied:\n${allCopied.map((c) => `  ${c}`).join("\n")}`);
  }
  if (allSkipped.size > 0) {
    log.info(`No source .env for: ${[...allSkipped].join(", ")}`);
  }

  outro(`Done`);
});

export function makeEnvSyncCommand(fs?: FileSystemBackend) {
  return effectCommand(
    defineCommand({
      meta: {
        name: "sync",
        description: "Copy .env files from .env/<app>/ to all worktrees, preserving nested paths",
      },
      args: {
        ...hubArgs,
      },
      async run({ args }) {
        await runCommand(envSyncEffect(args), { name: "env sync", backends: { fs } });
      },
    })
  );
}

export const syncCommand = makeEnvSyncCommand();
