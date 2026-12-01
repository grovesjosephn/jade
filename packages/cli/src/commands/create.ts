import { defineCommand } from "citty";
import { outro, cancel, progressReporter } from "../adapters/ui.ts";
import { type GitBackend, realGitBackend } from "../adapters/git-backend.ts";
import { type FileSystemBackend, realFileSystemBackend } from "../adapters/fs-backend.ts";
import { type ConfigBackend, realConfigBackend } from "../core/config-backend.ts";
import { runGh as defaultRunGh, type GhRunner } from "../adapters/gh.ts";
import { createLocalApp } from "../core/create-app.ts";
import { hubArgs, resolveHub } from "../core/hub.ts";

export function makeCreateCommand(
  git: GitBackend = realGitBackend,
  fs: FileSystemBackend = realFileSystemBackend,
  config: ConfigBackend = realConfigBackend,
  runGh: GhRunner = defaultRunGh
) {
  return defineCommand({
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
      const hub = await resolveHub(args, fs);

      if (!hub) {
        cancel(`Not in a jade hub. Run 'jade init' first.`);
        process.exit(1);
      }

      const result = await createLocalApp(
        hub,
        {
          name: args.name as string,
          branch: args.branch as string,
          workspaces: args.groups as string | undefined,
          remote: Boolean(args.remote),
          public: Boolean(args.public),
          cwd: process.cwd(),
        },
        { git, fs, config, runGh },
        progressReporter()
      );
      if (!result.ok) {
        if (result.error !== null) cancel(result.error);
        process.exit(1);
      }
      outro(result.message);
    },
  });
}

export default makeCreateCommand();
