import { resolve } from "path";
import type { FileSystemBackend } from "../adapters/fs-backend.ts";
import type { GitBackend } from "../adapters/git/backend.ts";
import type { GhRunner } from "../adapters/gh.ts";
import type { ConfigBackend } from "./config-backend.ts";
import { addAppToConfig } from "./config.ts";
import { currentHubWorkspace, directCheckoutProblem, listWorktreeDirs } from "./hub-scan.ts";
import { getBarePath, getWorkspacePath } from "./layout.ts";
import { isUsableName } from "./names.ts";
import { publishApp } from "./publish.ts";
import { recordAppBranch } from "./workspace-meta.ts";
import { inWork } from "../runtime/run-context.ts";

/**
 * A new, local-only repository as an app: `jade create <name>`, also spelled
 * `jade add --new <name>`. Both commands call createLocalApp, so they can't
 * drift apart; each only renders what it reports.
 */

/**
 * Which feature workspaces get a worktree for the new app. Default: the workspace the
 * command runs from (you're usually creating the repo mid-feature), never
 * `main`, which always gets one.
 */
export function selectWorkspaces(workspacesArg: string | undefined, current: string | null, existing: string[]): string[] {
  const features = existing.filter((g) => g !== "main");
  if (workspacesArg === undefined) return current && current !== "main" ? [current] : [];
  if (workspacesArg === "none") return [];
  if (workspacesArg === "all") return features;
  return workspacesArg
    .split(",")
    .map((g) => g.trim())
    .filter((g) => g && g !== "main");
}

export interface CreateAppOptions {
  name: string;
  /** The new repo's default branch */
  branch: string;
  /** Feature workspaces to add it to: a,b | all | none; undefined for the current workspace */
  workspaces?: string;
  /** Publish right away */
  remote: boolean;
  public: boolean;
  /** Where the command runs, for "the current workspace" */
  cwd: string;
}

/** How createLocalApp reports progress; the commands map it onto adapters/ui.ts */
export interface CreateAppProgress {
  intro(msg: string): void;
  start(msg: string): void;
  stop(msg: string): void;
  success(msg: string): void;
  warn(msg: string): void;
  info(msg: string): void;
}

export interface CreateAppDeps {
  git: GitBackend;
  fs: FileSystemBackend;
  config: ConfigBackend;
  runGh: GhRunner;
}

/**
 * - ok: the outro to print.
 * - not ok: the command exits 1, printing `error` as the fatal message when
 *   there is one (a failed publish has already explained itself).
 */
export type CreateAppResult = { ok: true; message: string } | { ok: false; error: string | null };

export async function createLocalApp(
  hub: string,
  opts: CreateAppOptions,
  deps: CreateAppDeps,
  progress: CreateAppProgress
): Promise<CreateAppResult> {
  const { git, fs, config, runGh } = deps;
  const appName = opts.name;
  const branch = opts.branch;
  if (!isUsableName(appName)) {
    return { ok: false, error: `'${appName}' isn't a usable app name (letters, digits, '.', '_' and '-')` };
  }

  const bareRepoPath = resolve(getBarePath(hub), appName);
  if (await fs.pathExists(bareRepoPath)) {
    return { ok: false, error: `App '${appName}' already exists in .bare/` };
  }

  const blocked = await directCheckoutProblem(hub, "main", fs);
  if (blocked) return { ok: false, error: `Can't create ${appName}: ${blocked}` };

  const existingWorkspaces = await listWorktreeDirs(hub, fs);
  const workspaces = selectWorkspaces(opts.workspaces, await currentHubWorkspace(hub, opts.cwd, fs), existingWorkspaces);
  const unknown = workspaces.filter((g) => !existingWorkspaces.includes(g));
  if (unknown.length > 0) {
    return { ok: false, error: `Unknown workspace(s): ${unknown.join(", ")}. See 'jade workspace list'.` };
  }

  progress.intro(`Creating ${appName}`);

  progress.start(`Initialising repository`);
  const mainWorkspacePath = getWorkspacePath(hub, "main");
  try {
    await fs.mkdirp(mainWorkspacePath);
    await inWork({ workspace: "main", app: appName }, () =>
      git.initRepo(bareRepoPath, resolve(mainWorkspacePath, appName), branch)
    );
  } catch (error) {
    progress.stop(`Could not create the repository`);
    return {
      ok: false,
      error: `${error}\n  (The first commit needs a git identity: ` + `git config --global user.name / user.email)`,
    };
  }
  await addAppToConfig(config, hub, appName, branch === "main" ? undefined : branch);
  progress.stop(`Created .bare/${appName} and main/${appName} on '${branch}'`);

  for (const workspace of workspaces) {
    const workspacePath = getWorkspacePath(hub, workspace);
    try {
      const actual = await inWork({ workspace, app: appName }, () =>
        git.worktreeAdd(bareRepoPath, resolve(workspacePath, appName), workspace)
      );
      // A review workspace lists the apps it expects; record the new one so
      // status and doctor don't treat it as stray.
      if (actual) await recordAppBranch(workspacePath, workspace, appName, actual, fs);
      progress.success(`Added to workspace/${workspace}/ on '${actual}'`);
    } catch (error) {
      progress.warn(`Could not add to workspace/${workspace}/: ${error}`);
    }
  }

  if (opts.remote) {
    progress.start(`Publishing`);
    try {
      const result = await publishApp(hub, appName, await config.readConfig(hub), git, runGh, {
        visibility: opts.public ? "public" : "private",
        allBranches: false,
      });
      progress.stop(`Published to ${result.url}`);
    } catch (error) {
      progress.stop(`Publish failed; ${appName} was created locally`);
      progress.warn(error instanceof Error ? error.message : String(error));
      progress.info(`Retry with: jade publish ${appName}`);
      return { ok: false, error: null };
    }
    return { ok: true, message: `${appName} is ready` };
  }

  return {
    ok: true,
    message: `${appName} is local only (.bare/${appName} is the only copy). Run 'jade publish ${appName}' when ready.`,
  };
}
