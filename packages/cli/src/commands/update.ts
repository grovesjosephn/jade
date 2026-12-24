import { defineCommand } from "citty";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { requireHub } from "../core/require-hub.ts";
import { CommandFailed } from "../runtime/errors.ts";
import { callResult } from "../runtime/instrument.ts";
import { effectCommand, runCommand } from "../runtime/runtime.ts";
import { Files, Git, core } from "../runtime/services.ts";
import { resolve } from "path";
import { intro, outro, log, spinner } from "../adapters/ui.ts";
import { directCheckoutProblem, listBareRepos } from "../core/hub-scan.ts";
import { getBarePath, getWorkspacePath } from "../core/layout.ts";
import type { GitBackend } from "../adapters/git/backend.ts";
import type { FileSystemBackend } from "../adapters/fs-backend.ts";
import { hubArgs } from "../core/hub.ts";
import { withWork } from "../runtime/run-context.ts";

export const updateEffect = Effect.fn("jade.update")(function* (args: {
  verbose?: boolean;
  hub?: unknown;
  workspace?: unknown;
}) {
  const hub = yield* requireHub(args);
  const git = yield* Git;
  const files = yield* Files;
  const verbose = Boolean(args.verbose);

  const bareRepos = yield* core("listBareRepos", (b) => listBareRepos(hub, b.fs));
  const barePath = getBarePath(hub);
  const mainPath = getWorkspacePath(hub, "main");

  if (bareRepos.length === 0) {
    return yield* new CommandFailed({ message: `No apps found. Add apps with 'jade add <repo-url>'` });
  }

  // Git run in main/<app> would act on the checkout that main/ is.
  const blocked = yield* core("directCheckoutProblem", (b) => directCheckoutProblem(hub, "main", b.fs));
  if (blocked) return yield* new CommandFailed({ message: `Can't update: ${blocked}` });

  if (verbose) intro(`Updating main workspace`);

  const updated: string[] = [];
  const localOnly: string[] = [];
  const failed: { name: string; error: unknown }[] = [];
  const s = verbose ? spinner() : undefined;

  for (const appName of bareRepos) {
    const work = { workspace: "main", app: appName };
    const bareRepoPath = resolve(barePath, appName);
    const appWorktreePath = resolve(mainPath, appName);

    if (!(yield* files.pathExists(appWorktreePath))) continue;
    const origin = yield* callResult(git.hasOrigin(bareRepoPath).pipe(withWork(work)));
    if (Result.isFailure(origin)) {
      const error = origin.failure;
      if (verbose) log.warn(`${appName}: ${error}`);
      failed.push({ name: appName, error });
      continue;
    }
    if (!origin.success) {
      localOnly.push(appName);
      continue;
    }

    s?.start(`Updating ${appName}`);
    const pulled = yield* callResult(git.pullFF(appWorktreePath).pipe(withWork(work)));
    if (Result.isSuccess(pulled)) {
      updated.push(appName);
      s?.stop(`Updated ${appName}`);
    } else {
      const error = pulled.failure;
      s?.stop(`Failed ${appName}`);
      if (verbose) log.warn(`${appName}: ${error}`);
      failed.push({ name: appName, error });
    }
  }

  if (verbose) {
    if (updated.length > 0) log.success(`Updated: ${updated.join(", ")}`);
    if (localOnly.length > 0) log.info(`Skipped, not published yet: ${localOnly.join(", ")}`);
    if (failed.length > 0) log.warn(`Failed: ${failed.map((f) => f.name).join(", ")}`);
    outro(`Done`);
  } else {
    const parts: string[] = [];
    if (updated.length > 0) parts.push(`${updated.length} updated`);
    if (failed.length > 0) parts.push(`${failed.length} failed`);
    if (localOnly.length > 0) parts.push(`${localOnly.length} local only`);
    const summary = parts.length > 0 ? parts.join(", ") : "nothing to update";
    log.info(`main: ${summary}`);
    for (const { name, error } of failed) {
      log.warn(`  ${name}: ${error}`);
    }
  }
});

export function makeUpdateCommand(git?: GitBackend, fs?: FileSystemBackend) {
  return effectCommand(
    defineCommand({
      meta: {
        name: "update",
        description: "Fetch latest and fast-forward the main workspace",
      },
      args: {
        verbose: {
          type: "boolean",
          alias: "v",
          description: "Show per-app fetch/pull details",
          default: false,
        },
        ...hubArgs,
      },
      async run({ args }) {
        await runCommand(updateEffect({ ...args, verbose: Boolean(args.verbose) }), {
          name: "update",
          backends: { git, fs },
        });
      },
    })
  );
}

export default makeUpdateCommand();
