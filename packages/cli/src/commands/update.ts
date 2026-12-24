import { defineCommand } from "citty";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { requireHub } from "../core/require-hub.ts";
import { CommandFailed } from "../runtime/errors.ts";
import { attemptOrDie, orDieWithCause } from "../runtime/instrument.ts";
import { effectCommand, runCommand } from "../runtime/runtime.ts";
import { Files, Git } from "../runtime/services.ts";
import { resolve } from "path";
import { intro, outro, log, spinner } from "../adapters/ui.ts";
import { directCheckoutProblem, getBarePath, getWorkspacePath, listBareRepos } from "../core/layout.ts";
import type { GitBackend } from "../adapters/git-backend.ts";
import type { FileSystemBackend } from "../adapters/fs-backend.ts";
import { hubArgs } from "../core/hub.ts";

export const updateEffect = Effect.fn("jade.update")(function* (args: {
  verbose?: boolean;
  hub?: unknown;
  workspace?: unknown;
}) {
  const hub = yield* requireHub(args);
  const git = yield* Git;
  const files = yield* Files;
  const verbose = Boolean(args.verbose);

  const bareRepos = yield* attemptOrDie("listBareRepos", () => listBareRepos(hub, files.backend));
  const barePath = getBarePath(hub);
  const mainPath = getWorkspacePath(hub, "main");

  if (bareRepos.length === 0) {
    return yield* new CommandFailed({ message: `No apps found. Add apps with 'jade add <repo-url>'` });
  }

  // Git run in main/<app> would act on the checkout that main/ is.
  const blocked = yield* attemptOrDie("directCheckoutProblem", () => directCheckoutProblem(hub, "main", files.backend));
  if (blocked) return yield* new CommandFailed({ message: `Can't update: ${blocked}` });

  if (verbose) intro(`Updating main workspace`);

  const updated: string[] = [];
  const localOnly: string[] = [];
  const failed: { name: string; error: unknown }[] = [];
  const s = verbose ? spinner() : undefined;

  for (const appName of bareRepos) {
    const bareRepoPath = resolve(barePath, appName);
    const appWorktreePath = resolve(mainPath, appName);

    if (!(yield* orDieWithCause(files.pathExists(appWorktreePath)))) continue;
    const origin = yield* Effect.result(git.hasOrigin(bareRepoPath));
    if (Result.isFailure(origin)) {
      const error = origin.failure.cause;
      if (verbose) log.warn(`${appName}: ${error}`);
      failed.push({ name: appName, error });
      continue;
    }
    if (!origin.success) {
      localOnly.push(appName);
      continue;
    }

    s?.start(`Updating ${appName}`);
    const pulled = yield* Effect.result(git.pullFF(appWorktreePath));
    if (Result.isSuccess(pulled)) {
      updated.push(appName);
      s?.stop(`Updated ${appName}`);
    } else {
      const error = pulled.failure.cause;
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
