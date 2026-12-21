import { defineCommand } from "citty";
import * as Effect from "effect/Effect";
import { CommandFailed } from "../runtime/errors.ts";
import { orDieWithCause } from "../runtime/instrument.ts";
import { effectCommand, runCommand } from "../runtime/runtime.ts";
import { Config, Files } from "../runtime/services.ts";
import { resolve } from "path";
import { intro, outro, log } from "../adapters/ui.ts";
import { getBarePath, getMainWorktreePath, getWorktreeContainerPath } from "../core/layout.ts";
import type { FileSystemBackend } from "../adapters/fs-backend.ts";
import type { ConfigBackend } from "../core/config-backend.ts";

const initEffect = Effect.fn("jade.init")(function* (args: { path: string; orgUrl?: string }) {
  const files = yield* Files;
  const config = yield* Config;
  const exists = (path: string) => orDieWithCause(files.pathExists(path));
  const mkdirp = (path: string) => orDieWithCause(files.mkdirp(path));

  const hub = resolve(args.path);
  const barePath = getBarePath(hub);
  const mainPath = getMainWorktreePath(hub);
  const worktreeContainerPath = getWorktreeContainerPath(hub);

  intro(`Initializing hub at: ${hub}`);

  const hubExists = yield* exists(hub);
  if (hubExists && (yield* exists(barePath))) {
    return yield* new CommandFailed({ message: `Hub already initialized at ${hub}` });
  }

  // Once .bare exists, a later init refuses the directory. Finish creating the
  // hub and its config before delivering a pending interruption.
  yield* Effect.uninterruptible(
    Effect.gen(function* () {
      if (!hubExists) {
        yield* mkdirp(hub);
        log.success(`Created hub directory`);
      }

      yield* mkdirp(barePath);
      log.success(`Created .bare/ directory`);

      yield* mkdirp(mainPath);
      log.success(`Created main/ directory`);

      yield* mkdirp(worktreeContainerPath);
      log.success(`Created workspace/ directory`);

      yield* orDieWithCause(config.writeConfig(hub, { version: "1.0", apps: [], orgUrl: args.orgUrl }));
      log.success(`Created jade.json config`);
    })
  );

  outro(`Workspace initialized! Next: cd ${args.path} && jade add <repo-url>`);
});

export function makeInitCommand(fs?: FileSystemBackend, config?: ConfigBackend) {
  return effectCommand(
    defineCommand({
      meta: {
        name: "init",
        description: "Initialize a new hub",
      },
      args: {
        path: {
          type: "positional",
          description: "Hub directory path",
          required: true,
        },
        orgUrl: {
          type: "string",
          description: "GitHub organization URL",
        },
      },
      async run({ args }) {
        await runCommand(
          initEffect({ path: args.path as string, orgUrl: args.orgUrl as string | undefined }),
          { name: "init", backends: { fs, config } }
        );
      },
    })
  );
}

export default makeInitCommand();
