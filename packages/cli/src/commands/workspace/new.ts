import { defineCommand } from "citty";
import { resolve } from "path";
import { multiselect, isCancel } from "@clack/prompts";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { intro, outro, log, spinner, canPrompt } from "../../adapters/ui.ts";
import { directCheckoutProblem, listBareRepos } from "../../core/hub-scan.ts";
import { getBarePath, getWorkspacePath } from "../../core/layout.ts";
import { isSafeGitOperand, isUsableName } from "../../core/names.ts";
import type { GitBackend } from "../../adapters/git/backend.ts";
import { copyEnvToWorktree } from "../../core/env.ts";
import type { FileSystemBackend } from "../../adapters/fs-backend.ts";
import type { GitDiscoveryBackend } from "../../adapters/git/discovery.ts";
import { CommandFailed, HubNotFound } from "../../runtime/errors.ts";
import { callResult, catchCall, mapCallError } from "../../runtime/instrument.ts";
import { effectCommand, runCommand } from "../../runtime/runtime.ts";
import { CurrentDirectory, Files, Git, core } from "../../runtime/services.ts";
import { requestCd as defaultRequestCd } from "../../adapters/shell-cd.ts";
import { type PreHubContext, resolveLocation } from "../../core/context.ts";
import { recordWorkspaceApps, resolveAppsList, workspaceNewArgs } from "../../core/workspace-apps.ts";
import { chooseHomes, createStandaloneWorkspace, planStandaloneWorkspace } from "../../core/workspace-standalone.ts";
import { spanNames, withWork } from "../../runtime/run-context.ts";

export type SelectAppsFn = (apps: string[]) => Promise<string[] | symbol>;

const defaultSelectApps: SelectAppsFn = (apps) => {
  if (!canPrompt()) {
    // Nothing chosen: the caller cleans up and aborts as for an empty pick.
    log.error(`No terminal to pick apps in; pass -a for every app, or --apps ${apps.slice(0, 2).join(",") || "app1,app2"}`);
    return Promise.resolve([]);
  }
  return multiselect({
    message: "Select apps to add to this workspace",
    options: apps.map((a) => ({ value: a, label: a })),
    required: true,
  }) as Promise<string[] | symbol>;
};

async function resolveSelectedApps(
  bareRepos: string[],
  all: boolean,
  selectApps: SelectAppsFn
): Promise<string[] | null> {
  if (all) return bareRepos;
  const result = await selectApps(bareRepos);
  if (isCancel(result) || !Array.isArray(result) || result.length === 0) return null;
  return result;
}

export interface WorkspaceNewDeps {
  /** Read-only git for working out the stage when there's no hub */
  discovery?: GitDiscoveryBackend;
  /** Where the command runs; process.cwd() at run time by default */
  cwd?: string;
  /** Asks the shell wrapper to cd into the new workspace (adapters/shell-cd.ts) */
  requestCd?: (path: string) => unknown;
}

/**
 * `jade new <name>` before the hub: a workspace beside the home clones, each
 * app on a new branch `<name>` from its home's default branch.
 */
const runStandalone = Effect.fn("jade.workspace.new.standalone")(function* (
  context: PreHubContext,
  args: { name: string; all: boolean; apps?: string; from?: string },
  selectApps: SelectAppsFn,
  requestCd: (path: string) => unknown
) {
  const { name } = args;
  const choice = chooseHomes(context, { apps: args.apps, all: args.all });
  if (choice.kind === "error") return yield* new CommandFailed({ message: choice.message });
  let homes = choice.homes;
  if (choice.kind === "ask") {
    const picked = yield* core("selectApps", () => selectApps(choice.homes.map((h) => h.name)));
    if (isCancel(picked) || !Array.isArray(picked) || picked.length === 0) {
      return yield* new CommandFailed({ message: `No repos selected. Aborting.` });
    }
    homes = choice.homes.filter((h) => picked.includes(h.name));
  }

  const plan = yield* core("planStandaloneWorkspace", (b) =>
    planStandaloneWorkspace(name, homes, { from: args.from }, b.fs)
  );
  if (!plan.ok) {
    return yield* plan.diagnostic
      ? new CommandFailed({ message: plan.reason, diagnostics: [plan.diagnostic] })
      : new CommandFailed({ message: plan.reason });
  }

  intro(plan.existing ? `Adding to workspace '${name}'` : `Creating workspace '${name}'`);
  if (plan.present.length > 0) log.warn(`Already in workspace '${name}', skipping: ${plan.present.join(", ")}`);

  const s = spinner();
  s.start(`Setting up ${plan.apps.map((a) => a.name).join(", ")}`);
  const notes: string[] = [];
  const result = yield* core("createStandaloneWorkspace", (b) =>
    createStandaloneWorkspace(plan, b.git, b.fs, (r) => {
      if (r.status === "added") {
        s.message(`Added ${r.name}`);
        notes.push(
          r.existingBranch
            ? `${r.name}: existing branch '${r.branch}'`
            : `${r.name}: new branch '${r.branch}' from ${r.startPoint}`
        );
      } else {
        notes.push(`${r.name}: not added (${r.error})`);
      }
    })
  );
  const added = result.results.filter((r) => r.status === "added");
  const failed = result.results.filter((r) => r.status === "failed");
  s.stop(added.length > 0 ? `Apps added` : `No apps added`);

  if (added.length === 0) {
    return yield* new CommandFailed({
      message:
        `Could not add any repo to '${name}'.\n` +
        notes.map((n) => `  ${n}`).join("\n") +
        (result.rolledBack ? `\n  Removed ${result.path} again.` : ""),
    });
  }

  log.success(`${plan.existing ? "Added to" : "Created"} ${result.path}:\n${notes.map((n) => `  ${n}`).join("\n")}`);
  const envCopied = added.filter((r) => r.status === "added" && r.envCopied).map((r) => r.name);
  if (envCopied.length > 0) log.success(`Copied .env for: ${envCopied.join(", ")}`);
  if (failed.length > 0) log.warn(`Skipped: ${failed.map((r) => r.name).join(", ")}`);
  log.info(`Uncommitted work in the home clone${homes.length > 1 ? "s" : ""} stays there.`);

  outro(`Workspace '${name}' ready at ${result.path}`);
  requestCd(result.path);
});

export interface WorkspaceNewArgs {
  name: string;
  all?: boolean;
  apps?: string;
  from?: string;
  hub?: unknown;
  workspace?: unknown;
}

/**
 * `jade new <name>` / `jade workspace new` as an Effect: one worktree per
 * chosen app on branch `<name>`, recorded in the workspace's metadata, .env
 * files copied. Refusals are `CommandFailed`; an unexpected failure is
 * reported as "Failed to create workspace".
 *
 * Ctrl-C part-way doesn't leave a workspace jade can't see: the worktrees
 * already made are recorded in the metadata (so `jade workspace remove`
 * cleans them up), and a new directory with none in it is removed.
 */
export const workspaceNewEffect = Effect.fn("jade.workspace.new")(function* (
  args: WorkspaceNewArgs,
  selectApps: SelectAppsFn = defaultSelectApps,
  requestCd: (path: string) => unknown = defaultRequestCd
) {
  const name = args.name;
  const all = Boolean(args.all);
  if (!isUsableName(name)) {
    return yield* new CommandFailed({
      message: `'${name}' isn't a usable workspace name (letters, digits, '.', '_' and '-', not starting with one of the last three)`,
    });
  }
  yield* Effect.annotateCurrentSpan(spanNames({ workspace: name }));
  const from = args.from;
  if (from !== undefined && !isSafeGitOperand(from)) {
    return yield* new CommandFailed({ message: `'${from}' isn't a usable --from value` });
  }

  const files = yield* Files;
  const cwd = yield* CurrentDirectory;
  const location = yield* core("resolveLocation", (b) => resolveLocation(args, { fs: b.fs, git: b.discovery, cwd }));
  if (location.stage === "none") {
    return yield* new HubNotFound({
      message:
        `Not in a jade hub, a git clone, or a folder of clones.\n` +
        `  Run 'jade new <name>' inside a clone (or a folder of clones), or make a hub with 'jade init'.`,
    });
  }
  if (location.stage !== "hub") {
    return yield* runStandalone(location, { name, all, apps: args.apps, from }, selectApps, requestCd);
  }

  const hub = location.hub;
  const worktreeDirPath = getWorkspacePath(hub, name);
  const blocked = yield* core("directCheckoutProblem", (b) => directCheckoutProblem(hub, name, b.fs));
  if (blocked) return yield* new CommandFailed({ message: blocked });
  const existing = yield* files.pathExists(worktreeDirPath);
  intro(existing ? `Adding apps to workspace '${name}'` : `Creating workspace`);

  return yield* createInHub(hub, name, worktreeDirPath, existing, args, selectApps, requestCd).pipe(
    withWork({ workspace: name }),
    // Anything unexpected reads as it always has.
    mapCallError((error) => new CommandFailed({ message: `Failed to create workspace: ${error}` }))
  );
});

/**
 * After Ctrl-C or when every add reported failure: make the workspace match
 * what is on disk, not what this run had finished bookkeeping for. An
 * interrupt can land after `git worktree add` made a worktree but before its
 * result came back, so every chosen app's directory is checked:
 *
 * - after a reported failure, plain unregistered directories are left alone;
 * - recovered worktrees are recorded in the workspace metadata (their branch
 *   read from git, else the workspace name), so `jade workspace remove`
 *   cleans it up like any other;
 * - nothing is deleted except the workspace directory itself, and only when
 *   it is new and empty (removeEmptyDir refuses anything else), so a
 *   registered worktree can never be removed out from under git.
 */
const recoverWorktrees = Effect.fnUntraced(function* (
  name: string,
  worktreeDirPath: string,
  existing: boolean,
  chosen: string[],
  bareRepos: string[],
  finished: Record<string, string>,
  recovery: { spinner: ReturnType<typeof spinner> } | { barePath: string }
) {
  const git = yield* Git;
  const files = yield* Files;
  const interruptedSpinner = "spinner" in recovery ? recovery.spinner : undefined;
  interruptedSpinner?.stop(`Stopped setting up '${name}'`);

  const branches: Record<string, string> = {};
  for (const appName of chosen) {
    const appPath = resolve(worktreeDirPath, appName);
    const onDisk = yield* files.pathExists(appPath).pipe(catchCall(() => Effect.succeed(false)));
    if (!onDisk) continue;
    if ("barePath" in recovery) {
      const trees = yield* git
        .worktreeList(resolve(recovery.barePath, appName))
        .pipe(withWork({ app: appName }), catchCall(() => Effect.succeed([])));
      const registered = trees.find((tree) => resolve(tree.path) === appPath);
      if (!registered) {
        log.warn(`Left ${appPath} untouched. Could not confirm it is a registered worktree.`);
        continue;
      }
      branches[appName] = registered.branch || name;
      continue;
    }
    branches[appName] =
      finished[appName] ?? (yield* git.currentBranch(appPath).pipe(withWork({ app: appName }), catchCall(() => Effect.succeed(name))));
  }
  const onDisk = Object.keys(branches);

  if (onDisk.length === 0) {
    const removed =
      !existing && (yield* files.removeEmptyDir(worktreeDirPath).pipe(Effect.as(true), catchCall(() => Effect.succeed(false))));
    if (interruptedSpinner) log.warn(`Interrupted before any app was added${removed ? `; removed workspace/${name}/` : ""}.`);
    return;
  }

  const recorded = yield* core("recordWorkspaceApps", (b) =>
    recordWorkspaceApps(worktreeDirPath, name, existing, onDisk, [], branches, bareRepos, b.fs)
  ).pipe(Effect.as(true), catchCall(() => Effect.succeed(false)));
  log.warn(
    `${interruptedSpinner ? "Interrupted." : "Git reported failure."} In workspace/${name}/ now: ${onDisk.join(", ")}` +
      (recorded ? "" : " (couldn't record them in the workspace metadata)") +
      `.\n  'jade workspace remove ${name}' removes them, or run this again for the rest.`
  );
});

const createInHub = Effect.fn("jade.workspace.new.hub")(function* (
  hub: string,
  name: string,
  worktreeDirPath: string,
  existing: boolean,
  args: WorkspaceNewArgs,
  selectApps: SelectAppsFn,
  requestCd: (path: string) => unknown
) {
  const git = yield* Git;
  const files = yield* Files;
  const removeIfNew = existing ? Effect.void : files.remove(worktreeDirPath);

  yield* files.mkdirp(worktreeDirPath);

  const bareRepos = yield* core("listBareRepos", (b) => listBareRepos(hub, b.fs));
  const barePath = getBarePath(hub);

  const presentApps: string[] = [];
  if (existing) {
    for (const app of bareRepos) if (yield* files.pathExists(resolve(worktreeDirPath, app))) presentApps.push(app);
  }
  const candidateApps = bareRepos.filter((app) => !presentApps.includes(app));

  if (bareRepos.length === 0) {
    log.success(`Created empty workspace directory workspace/${name}`);
    log.warn(`No apps found. Add apps with 'jade add <repo-url>'`);
    outro(`Done`);
    return;
  }

  if (existing && candidateApps.length === 0) {
    return yield* new CommandFailed({ message: `All apps are already in workspace '${name}'` });
  }

  let selectedApps: string[] | null;
  if (args.apps !== undefined) {
    const { selected, invalid, alreadyPresent } = resolveAppsList(args.apps, bareRepos, candidateApps);
    if (invalid.length > 0) {
      yield* removeIfNew;
      return yield* new CommandFailed({
        message: `Unknown app(s): ${invalid.join(", ")}. Available: ${bareRepos.join(", ")}`,
      });
    }
    if (alreadyPresent.length > 0) log.warn(`Already in workspace '${name}', skipping: ${alreadyPresent.join(", ")}`);
    selectedApps = selected.length > 0 ? selected : null;
  } else {
    selectedApps = yield* core("selectApps", () => resolveSelectedApps(candidateApps, Boolean(args.all), selectApps));
  }

  if (!selectedApps) {
    yield* removeIfNew;
    return yield* new CommandFailed({ message: `No apps selected. Aborting.` });
  }
  const chosen = selectedApps;

  const from = args.from;
  const created: string[] = [];
  /** app -> the branch its worktree ended up on */
  const branches: Record<string, string> = {};
  const skipped: string[] = [];
  const s = spinner();
  s.start(`Setting up apps for '${name}'`);

  const addWorktrees = Effect.gen(function* () {
    for (const appName of chosen) {
      const bareRepoPath = resolve(barePath, appName);
      const appWorktreePath = resolve(worktreeDirPath, appName);
      const added = yield* callResult(
        Effect.gen(function* () {
          if (from && (yield* git.listBranches(bareRepoPath)).includes(name)) {
            log.warn(`${appName}: branch '${name}' already exists, ignoring --from ${from}`);
          }
          return yield* git.worktreeAdd(bareRepoPath, appWorktreePath, name, from ? { from } : undefined);
        }).pipe(withWork({ app: appName }), Effect.withSpan("jade.workspace.new.app", { attributes: spanNames({ app: appName }) }))
      );
      if (Result.isFailure(added)) {
        log.warn(`Could not add ${appName}: ${added.failure}`);
        skipped.push(appName);
        continue;
      }
      const actualBranch = added.success;
      created.push(actualBranch !== name ? `${appName} (${actualBranch})` : appName);
      branches[appName] = actualBranch ?? name;
      s.message(`Added ${appName}`);
    }
  }).pipe(Effect.onInterrupt(() => recoverWorktrees(name, worktreeDirPath, existing, chosen, bareRepos, branches, { spinner: s })));
  yield* addWorktrees;

  s.stop(created.length > 0 ? `Apps added` : `No apps added`);

  if (created.length === 0) {
    yield* recoverWorktrees(name, worktreeDirPath, existing, chosen, bareRepos, branches, { barePath });
    return yield* new CommandFailed({ message: `Could not add any apps to '${name}'.` });
  }

  yield* core("recordWorkspaceApps", (b) =>
    recordWorkspaceApps(worktreeDirPath, name, existing, chosen, skipped, branches, bareRepos, b.fs)
  );

  const envCopied: string[] = [];
  for (const appName of chosen) {
    // Copying an env file creates its parent, which would make a failed add look present on retry.
    if (skipped.includes(appName)) continue;
    const appWorktreePath = resolve(worktreeDirPath, appName);
    if (yield* core("copyEnvToWorktree", (b) => copyEnvToWorktree(hub, appName, appWorktreePath, b.fs)).pipe(
      withWork({ app: appName })
    )) {
      envCopied.push(appName);
    }
  }

  if (created.length > 0) log.success(`Created in workspace/${name}/: ${created.join(", ")}`);
  if (envCopied.length > 0) log.success(`Copied .env for: ${envCopied.join(", ")}`);
  if (skipped.length > 0) log.warn(`Skipped: ${skipped.join(", ")}`);

  outro(`Workspace '${name}' ready! Next: cd workspace/${name}`);
  requestCd(worktreeDirPath);
});

export function makeWorkspaceNewCommand(
  git?: GitBackend,
  selectApps: SelectAppsFn = defaultSelectApps,
  fs?: FileSystemBackend,
  deps: WorkspaceNewDeps = {}
) {
  const requestCd = deps.requestCd ?? defaultRequestCd;
  return effectCommand(
    defineCommand({
      meta: {
        name: "new",
        description: "Create a new workspace (in a hub, or beside the clone or folder of clones you're in)",
      },
      args: workspaceNewArgs,
      async run({ args }) {
        await runCommand(
          workspaceNewEffect(
            {
              ...args,
              name: args.name as string,
              all: args.all as boolean,
              apps: args.apps as string | undefined,
              from: args.from as string | undefined,
            },
            selectApps,
            requestCd
          ),
          { name: "workspace new", backends: { git, fs, discovery: deps.discovery, cwd: deps.cwd } }
        );
      },
    })
  );
}
