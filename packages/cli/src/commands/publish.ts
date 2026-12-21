import { defineCommand } from "citty";
import * as Effect from "effect/Effect";
import { requireHub } from "../core/require-hub.ts";
import { CommandFailed } from "../runtime/errors.ts";
import { attempt, attemptOrDie } from "../runtime/instrument.ts";
import { effectCommand, runCommand } from "../runtime/runtime.ts";
import { Config, Files, Git } from "../runtime/services.ts";
import { intro, outro, log, spinner } from "../adapters/ui.ts";
import { isSafeGitOperand, listBareRepos } from "../core/layout.ts";
import { redactUrls } from "../core/redact.ts";
import type { GitBackend } from "../adapters/git-backend.ts";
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
  const git = yield* Git;
  const files = yield* Files;
  const config = yield* Config;

  const publishUrl = args.url;
  if (publishUrl !== undefined && !isSafeGitOperand(publishUrl)) {
    return yield* new CommandFailed({ message: `'${publishUrl}' isn't a usable --url` });
  }

  const appName = args.name;
  const bareRepos = yield* attemptOrDie("listBareRepos", () => listBareRepos(hub, files.backend));
  if (!bareRepos.includes(appName)) {
    return yield* new CommandFailed({ message: `App '${appName}' not found in .bare/` });
  }

  intro(`Publishing ${appName}`);
  const s = spinner();
  s.start(`Creating remote and pushing`);
  // Not cut short between creating the remote and pushing to it: Ctrl-C reaches
  // git/gh directly, and publishApp's error then says how to retry.
  const result = yield* Effect.uninterruptible(
    attempt("publishApp", async () =>
      publishApp(hub, appName, await config.backend.readConfig(hub), git.backend, runGh, {
        url: args.url,
        visibility: args.public ? "public" : "private",
        allBranches: Boolean(args.allBranches),
      })
    ).pipe(
      Effect.mapError((e) => {
        s.stop(`Publish failed`);
        return new CommandFailed({ message: e.cause instanceof Error ? e.cause.message : String(e.cause) });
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
