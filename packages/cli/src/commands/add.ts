import { defineCommand } from "citty";
import { resolve } from "path";
import { intro, outro, cancel, log, spinner, progressReporter } from "../adapters/ui.ts";
import { getBarePath, getCurrentWorkspace, getWorkspacePath, isSafeGitOperand, isUsableName } from "../core/layout.ts";
import { addAppToConfig } from "../core/config.ts";
import { redactUrls } from "../core/redact.ts";
import { buildOrgRepoUrl, deriveAppName, isRepoUrl } from "../core/repo-url.ts";
import { type GitBackend, realGitBackend } from "../adapters/git-backend.ts";
import { type FileSystemBackend, realFileSystemBackend } from "../adapters/fs-backend.ts";
import { type ConfigBackend, realConfigBackend } from "../core/config-backend.ts";
import { hubArgs, resolveHub } from "../core/hub.ts";
import { addAppToWorkspace } from "../core/workspace-apps.ts";
import { createLocalApp } from "../core/create-app.ts";
import { runGh as defaultRunGh, type GhRunner } from "../adapters/gh.ts";

export function makeAddCommand(
  git: GitBackend = realGitBackend,
  fs: FileSystemBackend = realFileSystemBackend,
  config: ConfigBackend = realConfigBackend,
  runGh: GhRunner = defaultRunGh
) {
  return defineCommand({
    meta: {
      name: "add",
      description:
        "Add a repository: register it in the hub (if new) and, inside a workspace, put it in that workspace too",
    },
    args: {
      repoNameOrUrl: {
        type: "positional",
        description: "Repository name (uses orgUrl from config) or full git URL; with --new, the name of the new app",
        required: true,
      },
      name: {
        type: "string",
        description: "App name (defaults to repo name)",
      },
      branch: {
        type: "string",
        alias: "b",
        description: "Default branch for the main workspace (auto-detected if not specified)",
      },
      new: {
        type: "boolean",
        description: "Create a new, local-only repository as an app instead of cloning (same as `jade create`)",
        default: false,
      },
      remote: {
        type: "boolean",
        description: "With --new: publish right away",
        default: false,
      },
      public: {
        type: "boolean",
        description: "With --new --remote: create a public repository (default: private)",
        default: false,
      },
      ...hubArgs,
    },
    async run({ args }) {
      if (args.new) {
        if (args.name) {
          cancel(`--name doesn't apply with --new: the name is the positional argument.`);
          process.exit(1);
        }
        // `jade create`, through the same core function.
        const hub = await resolveHub(args, fs);
        if (!hub) {
          cancel(`Not in a jade hub. Run 'jade init' first.`);
          process.exit(1);
        }
        const result = await createLocalApp(
          hub,
          {
            name: args.repoNameOrUrl as string,
            branch: (args.branch as string | undefined) ?? "main",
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
        return;
      }

      intro(`Adding repository`);

      const hub = await resolveHub(args, fs);

      if (!hub) {
        cancel(`Not in a jade hub. Run 'jade init' first.`);
        process.exit(1);
      }

      const input = args.repoNameOrUrl as string;
      let appName = args.name as string | undefined;

      if (!isSafeGitOperand(input)) {
        cancel(`'${input}' isn't a usable repository name or URL`);
        process.exit(1);
      }

      if (isRepoUrl(input)) {
        if (!appName) {
          const derived = deriveAppName(input);
          if (!derived) {
            cancel(`Could not extract app name from URL. Use --name flag.`);
            process.exit(1);
          }
          appName = derived;
        }
      } else {
        appName = appName || input;
      }

      // The app name becomes a directory under .bare/ and a repo name, so it must be a plain name.
      if (!isUsableName(appName)) {
        cancel(`'${appName}' isn't a usable app name. Pass --name <app> (letters, digits, '.', '_' and '-').`);
        process.exit(1);
      }

      // Inside a feature workspace the app also gets a worktree there; `main/` never counts.
      const current = getCurrentWorkspace(hub, process.cwd());
      const workspace = current && current !== "main" ? current : null;

      const barePath = getBarePath(hub);
      const bareRepoPath = resolve(barePath, appName);

      if (await fs.pathExists(bareRepoPath)) {
        if (!workspace) {
          cancel(`App '${appName}' already exists in .bare/`);
          process.exit(1);
        }
        // Already registered: all that's left is its worktree in this workspace.
        let added: Awaited<ReturnType<typeof addAppToWorkspace>>;
        try {
          added = await addAppToWorkspace(hub, workspace, appName, git, fs);
        } catch (error) {
          cancel(`Could not add ${appName} to workspace '${workspace}': ${error}`);
          process.exit(1);
        }
        if (added.status === "present") {
          cancel(`App '${appName}' is already in workspace '${workspace}'`);
          process.exit(1);
        }
        log.success(`Added ${appName} to workspace/${workspace}/ on '${added.branch}'`);
        if (added.envCopied) log.success(`Copied .env for: ${appName}`);
        outro(`${appName} is already in the hub, so only its worktree here was added`);
        return;
      }

      const jadeConfig = await config.readConfig(hub);
      let url: string;
      if (isRepoUrl(input)) {
        url = input;
      } else {
        if (!jadeConfig.orgUrl) {
          cancel(
            `No orgUrl configured. Either:\n` +
            `  1. Provide a full git URL: jade add https://github.com/org/repo\n` +
            `  2. Set orgUrl in jade.json, then use: jade add repo-name`
          );
          process.exit(1);
        }
        url = buildOrgRepoUrl(jadeConfig.orgUrl, input);
        log.info(`Using orgUrl from config: ${jadeConfig.orgUrl}`);
      }

      try {
        const cloneSpinner = spinner();
        cloneSpinner.start(`Cloning ${appName} from ${redactUrls(url)}`);
        await git.cloneBare(url, bareRepoPath);
        cloneSpinner.stop(`Cloned bare repository to .bare/${appName}`);

        const defaultBranch = args.branch as string | undefined;
        let detectedBranch: string | undefined;

        if (!defaultBranch) {
          const branchSpinner = spinner();
          branchSpinner.start(`Detecting default branch`);
          try {
            detectedBranch = await git.getDefaultBranch(bareRepoPath);
            branchSpinner.stop(`Default branch: ${detectedBranch}`);
          } catch (error) {
            branchSpinner.stop(`Could not detect default branch`);
            cancel(`Use --branch flag to specify: jade add ${input} --branch <branch-name>`);
            throw error;
          }
        }

        const worktreeSpinner = spinner();
        worktreeSpinner.start(`Setting up main workspace`);

        const mainWorkspacePath = getWorkspacePath(hub, "main");
        const mainWorktreePath = resolve(mainWorkspacePath, appName);

        if (!await fs.pathExists(mainWorktreePath)) {
          if (!await fs.pathExists(mainWorkspacePath)) {
            await fs.mkdirp(mainWorkspacePath);
          }

          const branchToUse = defaultBranch || detectedBranch;
          const actualBranch = await git.worktreeAdd(bareRepoPath, mainWorktreePath, branchToUse);
          worktreeSpinner.message(`Created main/${appName} (branch: ${actualBranch})`);
        }

        worktreeSpinner.stop(`Main workspace ready`);

        await addAppToConfig(config, hub, appName, defaultBranch);
        log.success(`Updated jade.json config`);

        if (workspace) {
          try {
            const added = await addAppToWorkspace(hub, workspace, appName, git, fs);
            if (added.status === "added") {
              log.success(`Added to workspace/${workspace}/ on '${added.branch}'`);
              if (added.envCopied) log.success(`Copied .env for: ${appName}`);
            }
          } catch (error) {
            log.warn(`Could not add to workspace/${workspace}/: ${error}`);
            log.info(`Retry with: jade workspace add --repo ${appName}`);
          }
        }

        outro(`Successfully added ${appName}!`);
      } catch (error) {
        cancel(`Failed to add repository: ${error}`);
        process.exit(1);
      }
    },
  });
}

export default makeAddCommand();
