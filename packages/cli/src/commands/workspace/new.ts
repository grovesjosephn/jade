import { defineCommand } from "citty";
import { resolve } from "path";
import { multiselect, isCancel } from "@clack/prompts";
import { intro, outro, cancel, fail, log, spinner, canPrompt } from "../../adapters/ui.ts";
import { getBarePath, getWorkspacePath, isDirectCheckout, isSafeGitOperand, isUsableName, listBareRepos } from "../../core/layout.ts";
import { type GitBackend, realGitBackend } from "../../adapters/git-backend.ts";
import { copyEnvToWorktree } from "../../core/env.ts";
import { type FileSystemBackend, realFileSystemBackend } from "../../adapters/fs-backend.ts";
import { type GitDiscoveryBackend, realGitDiscoveryBackend } from "../../adapters/git-discovery.ts";
import { requestCd as defaultRequestCd } from "../../adapters/shell-cd.ts";
import { type PreHubContext, resolveLocation } from "../../core/context.ts";
import { recordWorkspaceApps, resolveAppsList, workspaceNewArgs } from "../../core/workspace-apps.ts";
import { chooseHomes, createStandaloneWorkspace, planStandaloneWorkspace } from "../../core/workspace-standalone.ts";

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
async function runStandalone(
  context: PreHubContext,
  args: { name: string; all: boolean; apps?: string; from?: string },
  git: GitBackend,
  selectApps: SelectAppsFn,
  fs: FileSystemBackend,
  requestCd: (path: string) => unknown
): Promise<void> {
  const { name } = args;
  const choice = chooseHomes(context, { apps: args.apps, all: args.all });
  if (choice.kind === "error") {
    cancel(choice.message);
    process.exit(1);
  }
  let homes = choice.homes;
  if (choice.kind === "ask") {
    const picked = await selectApps(choice.homes.map((h) => h.name));
    if (isCancel(picked) || !Array.isArray(picked) || picked.length === 0) {
      cancel(`No repos selected. Aborting.`);
      process.exit(1);
    }
    homes = choice.homes.filter((h) => picked.includes(h.name));
  }

  const plan = await planStandaloneWorkspace(name, homes, { from: args.from }, fs);
  if (!plan.ok) {
    if (plan.diagnostic) fail(plan.diagnostic);
    else cancel(plan.reason);
    process.exit(1);
  }

  intro(plan.existing ? `Adding to workspace '${name}'` : `Creating workspace '${name}'`);
  if (plan.present.length > 0) log.warn(`Already in workspace '${name}', skipping: ${plan.present.join(", ")}`);

  const s = spinner();
  s.start(`Setting up ${plan.apps.map((a) => a.name).join(", ")}`);
  const notes: string[] = [];
  const result = await createStandaloneWorkspace(plan, git, fs, (r) => {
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
  });
  const added = result.results.filter((r) => r.status === "added");
  const failed = result.results.filter((r) => r.status === "failed");
  s.stop(added.length > 0 ? `Apps added` : `No apps added`);

  if (added.length === 0) {
    cancel(
      `Could not add any repo to '${name}'.\n` +
        notes.map((n) => `  ${n}`).join("\n") +
        (result.rolledBack ? `\n  Removed ${result.path} again.` : "")
    );
    process.exit(1);
  }

  log.success(`${plan.existing ? "Added to" : "Created"} ${result.path}:\n${notes.map((n) => `  ${n}`).join("\n")}`);
  const envCopied = added.filter((r) => r.status === "added" && r.envCopied).map((r) => r.name);
  if (envCopied.length > 0) log.success(`Copied .env for: ${envCopied.join(", ")}`);
  if (failed.length > 0) log.warn(`Skipped: ${failed.map((r) => r.name).join(", ")}`);
  log.info(`Uncommitted work in the home clone${homes.length > 1 ? "s" : ""} stays there.`);

  outro(`Workspace '${name}' ready at ${result.path}`);
  requestCd(result.path);
}

export function makeWorkspaceNewCommand(
  git: GitBackend = realGitBackend,
  selectApps: SelectAppsFn = defaultSelectApps,
  fs: FileSystemBackend = realFileSystemBackend,
  deps: WorkspaceNewDeps = {}
) {
  const requestCd = deps.requestCd ?? defaultRequestCd;
  return defineCommand({
    meta: {
      name: "new",
      description: "Create a new workspace (in a hub, or beside the clone or folder of clones you're in)",
    },
    args: workspaceNewArgs,
    async run({ args }) {
      const name = args.name as string;
      const all = args.all as boolean;
      if (!isUsableName(name)) {
        cancel(`'${name}' isn't a usable workspace name (letters, digits, '.', '_' and '-', not starting with one of the last three)`);
        process.exit(1);
      }
      const from = args.from as string | undefined;
      if (from !== undefined && !isSafeGitOperand(from)) {
        cancel(`'${from}' isn't a usable --from value`);
        process.exit(1);
      }

      const location = await resolveLocation(args, {
        fs,
        git: deps.discovery ?? realGitDiscoveryBackend,
        cwd: deps.cwd ?? process.cwd(),
      });
      if (location.stage === "none") {
        cancel(
          `Not in a jade hub, a git clone, or a folder of clones.\n` +
            `  Run 'jade new <name>' inside a clone (or a folder of clones), or make a hub with 'jade init'.`
        );
        process.exit(1);
      }
      if (location.stage !== "hub") {
        return runStandalone(
          location,
          { name, all, apps: args.apps as string | undefined, from },
          git,
          selectApps,
          fs,
          requestCd
        );
      }
      const hub = location.hub;
      const worktreeDirPath = getWorkspacePath(hub, name);
      if (await isDirectCheckout(worktreeDirPath, fs)) {
        cancel(`'${name}' is a Git checkout, not a workspace.`);
        process.exit(1);
      }
      const existing = await fs.pathExists(worktreeDirPath);

      intro(existing ? `Adding apps to workspace '${name}'` : `Creating workspace`);

      try {
        await fs.mkdirp(worktreeDirPath);

        const bareRepos = await listBareRepos(hub, fs);
        const barePath = getBarePath(hub);

        const presentApps = existing
          ? await Promise.all(bareRepos.map(async (app) => ({ app, exists: await fs.pathExists(resolve(worktreeDirPath, app)) })))
              .then((results) => results.filter((r) => r.exists).map((r) => r.app))
          : [];

        const candidateApps = bareRepos.filter((app) => !presentApps.includes(app));

        if (bareRepos.length === 0) {
          log.success(`Created empty workspace directory workspace/${name}`);
          log.warn(`No apps found. Add apps with 'jade add <repo-url>'`);
          outro(`Done`);
          return;
        }

        if (existing && candidateApps.length === 0) {
          cancel(`All apps are already in workspace '${name}'`);
          process.exit(1);
        }

        const appsArg = args.apps as string | undefined;
        let selectedApps: string[] | null;

        if (appsArg !== undefined) {
          const { selected, invalid, alreadyPresent } = resolveAppsList(appsArg, bareRepos, candidateApps);

          if (invalid.length > 0) {
            if (!existing) await fs.remove(worktreeDirPath);
            cancel(`Unknown app(s): ${invalid.join(", ")}. Available: ${bareRepos.join(", ")}`);
            process.exit(1);
          }
          if (alreadyPresent.length > 0) {
            log.warn(`Already in workspace '${name}', skipping: ${alreadyPresent.join(", ")}`);
          }

          selectedApps = selected.length > 0 ? selected : null;
        } else {
          selectedApps = await resolveSelectedApps(candidateApps, all, selectApps);
        }

        if (!selectedApps) {
          if (!existing) await fs.remove(worktreeDirPath);
          cancel(`No apps selected. Aborting.`);
          process.exit(1);
        }

        const from = args.from as string | undefined;
        const created: string[] = [];
        /** app -> the branch its worktree ended up on */
        const branches: Record<string, string> = {};
        const skipped: string[] = [];
        const s = spinner();
        s.start(`Setting up apps for '${name}'`);

        for (const appName of selectedApps) {
          const bareRepoPath = resolve(barePath, appName);
          const appWorktreePath = resolve(worktreeDirPath, appName);

          try {
            if (from && (await git.listBranches(bareRepoPath)).includes(name)) {
              log.warn(`${appName}: branch '${name}' already exists, ignoring --from ${from}`);
            }
            const actualBranch = await git.worktreeAdd(
              bareRepoPath,
              appWorktreePath,
              name,
              from ? { from } : undefined
            );
            created.push(actualBranch !== name ? `${appName} (${actualBranch})` : appName);
            branches[appName] = actualBranch ?? name;
            s.message(`Added ${appName}`);
          } catch (error) {
            log.warn(`Could not add ${appName}: ${error}`);
            skipped.push(appName);
          }
        }

        s.stop(created.length > 0 ? `Apps added` : `No apps added`);

        if (created.length === 0) {
          if (!existing) await fs.remove(worktreeDirPath);
          cancel(`Could not add any apps to '${name}'.`);
          process.exit(1);
        }

        await recordWorkspaceApps(worktreeDirPath, name, existing, selectedApps, skipped, branches, bareRepos, fs);

        const envCopied: string[] = [];
        for (const appName of selectedApps) {
          const appWorktreePath = resolve(worktreeDirPath, appName);
          if (await copyEnvToWorktree(hub, appName, appWorktreePath, fs)) {
            envCopied.push(appName);
          }
        }

        if (created.length > 0) {
          log.success(`Created in workspace/${name}/: ${created.join(", ")}`);
        }
        if (envCopied.length > 0) {
          log.success(`Copied .env for: ${envCopied.join(", ")}`);
        }
        if (skipped.length > 0) {
          log.warn(`Skipped: ${skipped.join(", ")}`);
        }

        outro(`Workspace '${name}' ready! Next: cd workspace/${name}`);
        requestCd(worktreeDirPath);
      } catch (error) {
        cancel(`Failed to create workspace: ${error}`);
        process.exit(1);
      }
    },
  });
}
