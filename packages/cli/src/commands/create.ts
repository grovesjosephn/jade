import { defineCommand } from "citty";
import * as Effect from "effect/Effect";
import { requireHub } from "../core/require-hub.ts";
import { CommandFailed } from "../runtime/errors.ts";
import { attemptOrDie } from "../runtime/instrument.ts";
import { effectCommand, runCommand } from "../runtime/runtime.ts";
import { Config, Files, Git } from "../runtime/services.ts";
import { outro, progressReporter } from "../adapters/ui.ts";
import type { GitBackend } from "../adapters/git-backend.ts";
import type { FileSystemBackend } from "../adapters/fs-backend.ts";
import type { ConfigBackend } from "../core/config-backend.ts";
import { runGh as defaultRunGh, type GhRunner } from "../adapters/gh.ts";
import { createLocalApp } from "../core/create-app.ts";
import { hubArgs } from "../core/hub.ts";

export interface CreateArgs {
  name: string;
  branch: string;
  groups?: string;
  remote?: boolean;
  public?: boolean;
  hub?: unknown;
  workspace?: unknown;
}

const createEffect = Effect.fn("jade.create")(function* (args: CreateArgs, runGh: GhRunner = defaultRunGh) {
  const hub = yield* requireHub(args);
  const git = yield* Git;
  const files = yield* Files;
  const config = yield* Config;

  // Several steps that only make sense together. Ctrl-C reaches git/gh directly, so
  // let createLocalApp see their failure and report where things stand.
  const result = yield* Effect.uninterruptible(
    attemptOrDie("createLocalApp", () =>
      createLocalApp(
        hub,
        {
          name: args.name,
          branch: args.branch,
          workspaces: args.groups,
          remote: Boolean(args.remote),
          public: Boolean(args.public),
          cwd: process.cwd(),
        },
        { git: git.backend, fs: files.backend, config: config.backend, runGh },
        progressReporter()
      )
    )
  );
  if (!result.ok) {
    return yield* new CommandFailed(
      result.error !== null ? { message: result.error } : { message: "", silent: true }
    );
  }
  outro(result.message);
});

export function makeCreateCommand(
  git?: GitBackend,
  fs?: FileSystemBackend,
  config?: ConfigBackend,
  runGh: GhRunner = defaultRunGh
) {
  return effectCommand(
    defineCommand({
      meta: {
        name: "create",
        description: "Create a new, local-only repository as an app (publish it later with `jade publish`)",
      },
      args: {
        name: {
          type: "positional",
          description: "App (and repository) name",
          required: true,
        },
        branch: {
          type: "string",
          alias: "b",
          description: "Default branch name",
          default: "main",
        },
        groups: {
          type: "string",
          description: "Feature workspaces to add the app to: a,b | all | none (default: the current workspace)",
        },
        remote: {
          type: "boolean",
          description: "Publish right away (same as running `jade publish` afterwards)",
          default: false,
        },
        public: {
          type: "boolean",
          description: "With --remote: create a public repository (default: private)",
          default: false,
        },
        ...hubArgs,
      },
      async run({ args }) {
        await runCommand(
          createEffect(
            {
              ...args,
              name: args.name as string,
              branch: args.branch as string,
              groups: args.groups as string | undefined,
              remote: Boolean(args.remote),
              public: Boolean(args.public),
            },
            runGh
          ),
          { name: "create", backends: { git, fs, config } }
        );
      },
    })
  );
}

export default makeCreateCommand();
