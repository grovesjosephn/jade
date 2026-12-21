import { defineCommand } from "citty";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { CommandFailed } from "../runtime/errors.ts";
import { attempt, attemptOrDie, orDieWithCause } from "../runtime/instrument.ts";
import { effectCommand, runCommand } from "../runtime/runtime.ts";
import { Config, Files, Git, GitDiscovery } from "../runtime/services.ts";
import { resolve } from "path";
import { intro, outro, cancel, log, spinner, progressReporter } from "../adapters/ui.ts";
import {
  currentHubWorkspace,
  directCheckoutProblem,
  getBarePath,
  getWorkspacePath,
  isSafeGitOperand,
  isUsableName,
} from "../core/layout.ts";
import { addAppToConfig } from "../core/config.ts";
import { redactUrls } from "../core/redact.ts";
import { buildOrgRepoUrl, deriveAppName, isRepoUrl } from "../core/repo-url.ts";
import type { GitBackend } from "../adapters/git-backend.ts";
import type { FileSystemBackend } from "../adapters/fs-backend.ts";
import type { ConfigBackend } from "../core/config-backend.ts";
import { hubArgs, resolveHub } from "../core/hub.ts";
import { addAppToWorkspace } from "../core/workspace-apps.ts";
import { createLocalApp } from "../core/create-app.ts";
import { runGh as defaultRunGh, type GhRunner } from "../adapters/gh.ts";
import type { GitDiscoveryBackend } from "../adapters/git-discovery.ts";
import { resolveContext } from "../core/context.ts";
import { addToStandaloneWorkspace, planStandaloneAdd } from "../core/standalone-add.ts";

export interface AddDeps {
  /** Where the command runs; process.cwd() at run time by default */
  cwd?: string;
  /** Read-only git for working out the stage when there's no hub */
  discovery?: GitDiscoveryBackend;
}

export interface AddArgs {
  repoNameOrUrl: string;
  name?: string;
  branch?: string;
  new?: boolean;
  remote?: boolean;
  public?: boolean;
  hub?: unknown;
  workspace?: unknown;
}

/**
 * `jade add` with no hub: put a repo (a clone beside the workspace's clones,
 * or a URL to clone there) into the current jade workspace.
 */
const addBeforeHub = Effect.fn("jade.add.standalone")(function* (args: AddArgs, cwd: string) {
  const git = yield* Git;
  const files = yield* Files;
  const fs = files.backend;
  const discovery = (yield* GitDiscovery).backend;
  const refuse = (message: string) => new CommandFailed({ message });

  if (args.new) return yield* refuse(`'jade add --new' needs a hub for now. Run 'jade init' to make one.`);
  const hubOnly = [args.branch && "-b/--branch", args.remote && "--remote", args.public && "--public"].filter(Boolean);
  if (hubOnly.length > 0) {
    return yield* refuse(`${hubOnly.join(", ")} only appl${hubOnly.length > 1 ? "y" : "ies"} in a hub.`);
  }

  const context = yield* attemptOrDie("resolveContext", () => resolveContext(cwd, { fs, git: discovery }));
  if (context.stage === "none" || context.stage === "hub") {
    return yield* refuse(
      `Not in a jade hub, a git clone, or a folder of clones.\n` +
        `  Run 'jade add <repo>' inside a jade workspace (make one with 'jade new <name>'), or make a hub with 'jade init'.`
    );
  }
  const plan = yield* attemptOrDie("planStandaloneAdd", () =>
    planStandaloneAdd(
      context,
      { input: args.repoNameOrUrl, name: args.name, cwd, accept: "any" },
      { fs, discovery }
    )
  );
  if (!plan.ok) return yield* refuse(plan.reason);

  intro(`Adding ${plan.name} to workspace '${plan.workspace.name}'`);
  const s = spinner();
  s.start(plan.url ? `Cloning ${redactUrls(plan.url)} to ${plan.home}` : `Adding ${plan.name}`);
  // Clone and worktree are one step: a Ctrl-C reaches git, and the result says what's kept.
  const result = yield* Effect.uninterruptible(
    attemptOrDie("addToStandaloneWorkspace", () =>
      addToStandaloneWorkspace(plan, { git: git.backend, fs, discovery }, () => s.message(`Cloned; adding ${plan.name}`))
    )
  );
  if (!result.ok) {
    s.stop(`Not added`);
    return yield* refuse(
      redactUrls(result.reason) +
        (result.cloned ? `\n  The clone at ${plan.home} is kept; once that's fixed, run 'jade add ${plan.name}'.` : "")
    );
  }
  s.stop(result.cloned ? `Cloned to ${plan.home}` : `Added`);

  const { app } = result;
  log.success(
    `Added ${app.path}: ` +
      (app.existingBranch ? `existing branch '${app.branch}'` : `new branch '${app.branch}' from ${app.startPoint}`)
  );
  if (app.envCopied) log.success(`Copied .env for: ${plan.name}`);
  const repos = [...plan.workspace.apps.map((a) => a.name), plan.name].sort();
  outro(`Workspace '${plan.workspace.name}' now has ${repos.join(", ")}`);
});

/**
 * `jade add` as an Effect. A clone can be cancelled (git removes what it had
 * made); once it's done, putting the app in place runs to the end so the hub
 * never holds a bare repo that jade.json doesn't know.
 */
const addEffect = Effect.fn("jade.add")(function* (
  args: AddArgs,
  runGh: GhRunner = defaultRunGh,
  cwd: string = process.cwd()
) {
  const git = yield* Git;
  const files = yield* Files;
  const config = yield* Config;
  const fs = files.backend;
  const refuse = (message: string) => new CommandFailed({ message });
  const exists = (path: string) => orDieWithCause(files.pathExists(path));
  const hub = yield* attemptOrDie("resolveHub", () => resolveHub(args, fs, cwd));
  if (!hub) {
    const discovery = yield* GitDiscovery;
    const canonical = yield* attemptOrDie("canonical", () => discovery.backend.canonical(cwd));
    return yield* addBeforeHub(args, canonical);
  }
  if (args.new) {
    if (args.name) return yield* refuse(`--name doesn't apply with --new: the name is the positional argument.`);
    // `jade create`, through the same core function.
    const result = yield* Effect.uninterruptible(
      attemptOrDie("createLocalApp", () =>
        createLocalApp(
          hub,
          {
            name: args.repoNameOrUrl,
            branch: args.branch ?? "main",
            remote: Boolean(args.remote),
            public: Boolean(args.public),
            cwd,
          },
          { git: git.backend, fs, config: config.backend, runGh },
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
    return;
  }

  intro(`Adding repository`);

  const input = args.repoNameOrUrl;
  let appName = args.name;

  if (!isSafeGitOperand(input)) return yield* refuse(`'${input}' isn't a usable repository name or URL`);

  if (isRepoUrl(input)) {
    if (!appName) {
      const derived = deriveAppName(input);
      if (!derived) return yield* refuse(`Could not extract app name from URL. Use --name flag.`);
      appName = derived;
    }
  } else {
    appName = appName || input;
  }
  const name = appName;

  // The app name becomes a directory under .bare/ and a repo name, so it must be a plain name.
  if (!isUsableName(name)) {
    return yield* refuse(`'${name}' isn't a usable app name. Pass --name <app> (letters, digits, '.', '_' and '-').`);
  }

  // Inside a feature workspace the app also gets a worktree there; `main/` never counts.
  const current = yield* attemptOrDie("currentHubWorkspace", () => currentHubWorkspace(hub, cwd, fs));
  const workspace = current && current !== "main" ? current : null;

  const barePath = getBarePath(hub);
  const bareRepoPath = resolve(barePath, name);
  const addToCurrent = (into: string) =>
    attempt("addAppToWorkspace", () => addAppToWorkspace(hub, into, name, git.backend, fs));

  if (yield* exists(bareRepoPath)) {
    if (!workspace) return yield* refuse(`App '${name}' already exists in .bare/`);
    // Already registered: all that's left is its worktree in this workspace.
    const added = yield* Effect.uninterruptible(
      addToCurrent(workspace).pipe(
        Effect.mapError((e) => new CommandFailed({ message: `Could not add ${name} to workspace '${workspace}': ${e.cause}` }))
      )
    );
    if (added.status === "present") return yield* refuse(`App '${name}' is already in workspace '${workspace}'`);
    log.success(`Added ${name} to workspace/${workspace}/ on '${added.branch}'`);
    if (added.envCopied) log.success(`Copied .env for: ${name}`);
    outro(`${name} is already in the hub, so only its worktree here was added`);
    return;
  }

  // main/<app> would be nested in it. Said before cloning anything.
  const blocked = yield* attemptOrDie("directCheckoutProblem", () => directCheckoutProblem(hub, "main", fs));
  if (blocked) return yield* refuse(`Can't add ${name}: ${blocked}`);

  const jadeConfig = yield* orDieWithCause(config.readConfig(hub));
  let url: string;
  if (isRepoUrl(input)) {
    url = input;
  } else {
    if (!jadeConfig.orgUrl) {
      return yield* refuse(
        `No orgUrl configured. Either:\n` +
          `  1. Provide a full git URL: jade add https://github.com/org/repo\n` +
          `  2. Set orgUrl in jade.json, then use: jade add repo-name`
      );
    }
    url = buildOrgRepoUrl(jadeConfig.orgUrl, input);
    log.info(`Using orgUrl from config: ${jadeConfig.orgUrl}`);
  }

  const defaultBranch = args.branch;
  const register = Effect.gen(function* () {
    let detectedBranch: string | undefined;

    if (!defaultBranch) {
      const branchSpinner = spinner();
      branchSpinner.start(`Detecting default branch`);
      const detected = yield* Effect.result(git.getDefaultBranch(bareRepoPath));
      if (Result.isFailure(detected)) {
        branchSpinner.stop(`Could not detect default branch`);
        cancel(`Use --branch flag to specify: jade add ${input} --branch <branch-name>`);
        return yield* detected.failure;
      }
      detectedBranch = detected.success;
      branchSpinner.stop(`Default branch: ${detectedBranch}`);
    }

    const worktreeSpinner = spinner();
    worktreeSpinner.start(`Setting up main workspace`);

    const mainWorkspacePath = getWorkspacePath(hub, "main");
    const mainWorktreePath = resolve(mainWorkspacePath, name);

    if (!(yield* files.pathExists(mainWorktreePath))) {
      if (!(yield* files.pathExists(mainWorkspacePath))) yield* files.mkdirp(mainWorkspacePath);
      const branchToUse = defaultBranch || detectedBranch;
      const actualBranch = yield* git.worktreeAdd(bareRepoPath, mainWorktreePath, branchToUse);
      worktreeSpinner.message(`Created main/${name} (branch: ${actualBranch})`);
    }

    worktreeSpinner.stop(`Main workspace ready`);

    yield* attempt("addAppToConfig", () => addAppToConfig(config.backend, hub, name, defaultBranch));
    log.success(`Updated jade.json config`);

    if (workspace) {
      const added = yield* Effect.result(addToCurrent(workspace));
      if (Result.isFailure(added)) {
        log.warn(`Could not add to workspace/${workspace}/: ${added.failure.cause}`);
        log.info(`Retry with: jade workspace add --repo ${name}`);
      } else if (added.success.status === "added") {
        log.success(`Added to workspace/${workspace}/ on '${added.success.branch}'`);
        if (added.success.envCopied) log.success(`Copied .env for: ${name}`);
      }
    }

    outro(`Successfully added ${name}!`);
  });

  yield* Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const cloneSpinner = spinner();
      cloneSpinner.start(`Cloning ${name} from ${redactUrls(url)}`);
      yield* restore(git.cloneBare(url, bareRepoPath)).pipe(
        Effect.onInterrupt(() => Effect.sync(() => cloneSpinner.stop(`Stopped cloning ${name}`)))
      );
      cloneSpinner.stop(`Cloned bare repository to .bare/${name}`);
      yield* register;
    })
  ).pipe(
    Effect.catchTag("BackendError", (e) =>
      Effect.fail(new CommandFailed({ message: `Failed to add repository: ${e.cause}` }))
    )
  );
});

export function makeAddCommand(
  git?: GitBackend,
  fs?: FileSystemBackend,
  config?: ConfigBackend,
  runGh: GhRunner = defaultRunGh,
  deps: AddDeps = {}
) {
  return effectCommand(
    defineCommand({
      meta: {
        name: "add",
        description:
          "Add a repository: register it in the hub (if new) and, inside a workspace, put it in that workspace too (before a hub: bring a clone, or a URL to clone, into the current workspace)",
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
        await runCommand(
          addEffect(
            {
              ...args,
              repoNameOrUrl: args.repoNameOrUrl as string,
              name: args.name as string | undefined,
              branch: args.branch as string | undefined,
              new: Boolean(args.new),
              remote: Boolean(args.remote),
              public: Boolean(args.public),
            },
            runGh,
            deps.cwd ?? process.cwd()
          ),
          { name: "add", backends: { git, fs, config, discovery: deps.discovery } }
        );
      },
    })
  );
}

export default makeAddCommand();
