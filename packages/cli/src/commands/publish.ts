import { defineCommand } from "citty";
import * as Effect from "effect/Effect";
import { requireHub } from "../core/require-hub.ts";
import { CommandFailed } from "../runtime/errors.ts";
import { mapCallError } from "../runtime/instrument.ts";
import { effectCommand, runCommand } from "../runtime/runtime.ts";
import { core } from "../runtime/services.ts";
import { intro, outro, log, spinner } from "../adapters/ui.ts";
import { isSafeGitOperand } from "../core/names.ts";
import { listBareRepos } from "../core/hub-scan.ts";
import { redactUrls } from "../core/redact.ts";
import type { GitBackend } from "../adapters/git/backend.ts";
import type { FileSystemBackend } from "../adapters/fs-backend.ts";
import type { ConfigBackend } from "../core/config-backend.ts";
import { runGh as defaultRunGh, type GhRunner } from "../adapters/gh.ts";
import { publishApp } from "../core/publish.ts";
import { hubArgs } from "../core/hub.ts";

export interface PublishArgs {
  name: string;
  url?: string;
  public?: boolean;
  allBranches?: boolean;
  hub?: unknown;
  workspace?: unknown;
}

const publishEffect = Effect.fn("jade.publish")(function* (args: PublishArgs, runGh: GhRunner = defaultRunGh) {
  const hub = yield* requireHub(args);

  const publishUrl = args.url;
  if (publishUrl !== undefined && !isSafeGitOperand(publishUrl)) {
    return yield* new CommandFailed({ message: `'${publishUrl}' isn't a usable --url` });
  }

  const appName = args.name;
  const bareRepos = yield* core("listBareRepos", (b) => listBareRepos(hub, b.fs));
  if (!bareRepos.includes(appName)) {
    return yield* new CommandFailed({ message: `App '${appName}' not found in .bare/` });
  }

  intro(`Publishing ${appName}`);
  const s = spinner();
  s.start(`Creating remote and pushing`);
  // Not cut short between creating the remote and pushing to it: Ctrl-C reaches
  // git/gh directly, and publishApp's error then says how to retry.
  const result = yield* Effect.uninterruptible(
    core("publishApp", async (b) =>
      publishApp(hub, appName, await b.config.readConfig(hub), b.git, runGh, {
        url: args.url,
        visibility: args.public ? "public" : "private",
        allBranches: Boolean(args.allBranches),
      })
    ).pipe(
      mapCallError((error) => {
        s.stop(`Publish failed`);
        return new CommandFailed({ message: error instanceof Error ? error.message : String(error) });
      })
    )
  );
  s.stop(`Pushed ${result.pushed.join(", ")} to ${redactUrls(result.url)}`);
  if (result.unpushed.length > 0) {
    log.info(
      `Not pushed: ${result.unpushed.join(", ")}. Push each when ready with ` +
        `'git push -u origin <branch>' (or re-run with --all-branches next time).`
    );
  }
  outro(`${appName} is published`);
});

export function makePublishCommand(
  git?: GitBackend,
  fs?: FileSystemBackend,
  config?: ConfigBackend,
  runGh: GhRunner = defaultRunGh
) {
  return effectCommand(
    defineCommand({
      meta: {
        name: "publish",
        description: "Create the remote for a local-only app (from `jade create`) and push it",
      },
      args: {
        name: {
          type: "positional",
          description: "App to publish",
          required: true,
        },
        url: {
          type: "string",
          description: "Push to this existing empty remote instead of running `gh repo create`",
        },
        public: {
          type: "boolean",
          description: "Create a public repository (default: private)",
          default: false,
        },
        allBranches: {
          type: "boolean",
          description: "Push every local branch, not just the default branch",
          default: false,
        },
        ...hubArgs,
      },
      async run({ args }) {
        await runCommand(
          publishEffect(
            {
              ...args,
              name: args.name as string,
              url: args.url as string | undefined,
              public: Boolean(args.public),
              allBranches: Boolean(args.allBranches),
            },
            runGh
          ),
          { name: "publish", backends: { git, fs, config } }
        );
      },
    })
  );
}

export default makePublishCommand();
