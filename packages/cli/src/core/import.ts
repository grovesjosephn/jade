import { relative, resolve } from "path";
import type { FileSystemBackend } from "../adapters/fs-backend.ts";
import type { GitBackend } from "../adapters/git/backend.ts";
import type { CarriedWork, ImportSource } from "../adapters/git/import.ts";
import { inWork } from "../runtime/run-context.ts";
import type { ConfigBackend } from "./config-backend.ts";
import { addAppToConfig } from "./config.ts";
import { directCheckoutProblem } from "./hub-scan.ts";
import { getBarePath, getWorkspacePath } from "./layout.ts";
import { isUsableName } from "./names.ts";
import { readWorkspaceMeta, recordAppBranch, writeWorkspaceMeta } from "./workspace-meta.ts";

/**
 * `jade import <path>`: an existing clone becomes an app, with its current
 * branch and uncommitted work in a workspace. `prepareImport` decides
 * everything and only reads; `importApp` writes, and `undoImport` takes back
 * what it wrote. Reading a comparison with the source is import-check.ts.
 */

/** Where the source's checked-out work goes: a feature workspace, or nowhere */
type ImportPlan =
  | { workspace: null }
  | {
      workspace: string;
      branch: string;
      /** The branch doesn't exist yet: create it at the source's HEAD */
      newBranch: boolean;
    }
  | { error: string };

/**
 * Turn a branch name into a workspace directory name: `feature/login` would
 * otherwise nest as workspace/feature/login/.
 */
export function toWorkspaceName(branch: string): string {
  return branch.replace(/\//g, "-");
}

/**
 * Decide which workspace gets the source's current branch and uncommitted work.
 * The work never goes into main/: that workspace stays on the default branch.
 *
 * - On a feature branch: a workspace named after it (or --group), on that branch.
 * - On the default branch or a detached HEAD: only with --group, as a new
 *   branch of that name at HEAD. Required for a detached HEAD, and when
 *   there's uncommitted work.
 */
export function planImport(
  source: Pick<ImportSource, "branch" | "dirty">,
  defaultBranch: string,
  workspaceArg: string | undefined
): ImportPlan {
  const onFeature = source.branch !== null && source.branch !== defaultBranch;
  if (workspaceArg !== undefined) {
    if (workspaceArg === "main") return { error: "--group can't be main; uncommitted work goes to a feature workspace" };
    if (!isUsableName(workspaceArg)) return { error: `'${workspaceArg}' isn't a usable workspace name` };
    return onFeature
      ? { workspace: workspaceArg, branch: source.branch!, newBranch: false }
      : { workspace: workspaceArg, branch: workspaceArg, newBranch: true };
  }
  if (onFeature) {
    const workspace = toWorkspaceName(source.branch!);
    if (!isUsableName(workspace)) {
      return { error: `branch '${source.branch}' can't be a workspace name; pass --group <name>` };
    }
    return { workspace: workspace, branch: source.branch!, newBranch: false };
  }
  // A detached HEAD may hold commits no branch has; without a workspace for them
  // they'd be lost once the source is deleted.
  if (source.branch === null) {
    return { error: "HEAD is detached; pass --group <name> to keep it on a new branch" };
  }
  if (source.dirty) {
    return {
      error: `the uncommitted work is on the default branch '${defaultBranch}'; pass --group <name> to put it on a new branch`,
    };
  }
  return { workspace: null };
}

/** Why the source can't be imported from where it is: one contains the other. Null when neither does. */
export function overlapProblem(hub: string, sourceRoot: string): string | null {
  const rel = relative(hub, sourceRoot);
  if (rel === "" || !rel.startsWith("..")) return `${sourceRoot} is already inside this jade hub`;
  if (!relative(sourceRoot, hub).startsWith("..")) {
    return `This jade hub is inside ${sourceRoot}; move one of them first`;
  }
  return null;
}

/** Everything an import will do, decided and checked before the first write */
export interface ImportJob {
  hub: string;
  app: string;
  source: ImportSource;
  defaultBranch: string;
  barePath: string;
  /** The app's worktree in main/ */
  mainPath: string;
  /** Where the source's current work goes; null leaves it at main/ only */
  workspace: ImportWorkspace | null;
}

interface ImportWorkspace {
  name: string;
  path: string;
  /** The app's worktree in it */
  appPath: string;
  branch: string;
  newBranch: boolean;
  /** It was there before the import, so undoing one leaves it */
  existed: boolean;
}

type Refusal = { ok: false; reason: string };
const no = (reason: string): Refusal => ({ ok: false, reason });

interface ImportBackends {
  git: GitBackend;
  fs: FileSystemBackend;
  config: ConfigBackend;
}

/** Settle names, branches and places, and refuse whatever would collide */
export async function prepareImport(
  hub: string,
  source: ImportSource,
  app: string,
  opts: { branch?: string; workspace?: string },
  { git, fs }: ImportBackends
): Promise<{ ok: true; job: ImportJob } | Refusal> {
  if (source.problem) return no(`Can't import ${source.root}: ${source.problem}`);
  if (!isUsableName(app)) {
    return no(`'${app}' isn't a usable app name (letters, digits, '.', '_' and '-'); pass --name`);
  }
  const barePath = resolve(getBarePath(hub), app);
  if (await fs.pathExists(barePath)) return no(`App '${app}' already exists in .bare/`);

  const defaultBranch = opts.branch ?? source.defaultBranch ?? source.branch;
  if (!defaultBranch) return no(`Could not tell the default branch; pass --branch <name>`);
  const hasBranch = (name: string) => inWork({ app }, () => git.sourceHasBranch(source.root, name));
  if (!(await hasBranch(defaultBranch))) {
    return no(`${source.root} has no branch '${defaultBranch}'; pass --branch <name>`);
  }

  const plan = planImport(source, defaultBranch, opts.workspace);
  if ("error" in plan) return no(`Can't place the current work: ${plan.error}`);
  if (plan.workspace && plan.newBranch && (await hasBranch(plan.branch))) {
    return no(`Branch '${plan.branch}' already exists in ${source.root}; pick another --group`);
  }
  for (const name of plan.workspace ? ["main", plan.workspace] : ["main"]) {
    const blocked = await directCheckoutProblem(hub, name, fs);
    if (blocked) return no(`Can't import into it: ${blocked}`);
  }

  const job: ImportJob = {
    hub,
    app,
    source,
    defaultBranch,
    barePath,
    mainPath: resolve(getWorkspacePath(hub, "main"), app),
    workspace: null,
  };
  if (plan.workspace === null) return { ok: true, job };

  const { workspace: name, branch, newBranch } = plan;
  const path = getWorkspacePath(hub, name);
  const workspace = { name, path, appPath: resolve(path, app), branch, newBranch, existed: await fs.pathExists(path) };
  const problem = await workspaceProblem(workspace, app, fs);
  return problem ? no(problem) : { ok: true, job: { ...job, workspace } };
}

/** Why an existing workspace can't take the app, or null */
async function workspaceProblem(ws: ImportWorkspace, app: string, fs: FileSystemBackend): Promise<string | null> {
  if (!ws.existed) return null;
  if (await fs.pathExists(ws.appPath)) return `workspace/${ws.name}/${app} already exists`;
  // A workspace whose name isn't its branch needs metadata saying so, or
  // doctor would re-create or re-attach the app on the wrong branch.
  if (ws.branch !== ws.name && !(await readWorkspaceMeta(ws.path, fs))) {
    return (
      `workspace/${ws.name}/ expects its apps on branch '${ws.name}', not '${ws.branch}'; ` +
      `pass --group <another-name>`
    );
  }
  return null;
}

/** The steps of `importApp`, each announced as it starts */
export type ImportStep = "bare" | "main" | "workspace" | "work";

/**
 * Copy the source into the hub: the bare repo, its worktrees, and the
 * uncommitted work, which it returns. If it throws, call `undoImport`. The
 * source itself is never changed.
 */
export async function importApp(
  job: ImportJob,
  { git, fs }: ImportBackends,
  onStep: (step: ImportStep) => void
): Promise<CarriedWork | null> {
  const { hub, source, barePath, mainPath, defaultBranch, workspace } = job;
  onStep("bare");
  await git.importBare(source.root, barePath, defaultBranch, source.remotes);

  onStep("main");
  await fs.mkdirp(getWorkspacePath(hub, "main"));
  await inWork({ workspace: "main" }, () => git.worktreeAdd(barePath, mainPath, defaultBranch));
  if (!workspace) return null;

  onStep("workspace");
  const { name, path, appPath, branch, newBranch } = workspace;
  await fs.mkdirp(path);
  const from = newBranch ? { from: source.head } : undefined;
  const actual = await inWork({ workspace: name }, () => git.worktreeAdd(barePath, appPath, branch, from));
  if (actual !== branch) throw new Error(`expected branch '${branch}' in workspace/${name}/, got '${actual}'`);
  if (!source.dirty) return null;

  onStep("work");
  return await inWork({ workspace: name }, () => git.carryWork(source.root, barePath, appPath));
}

/** Remove what a failed `importApp` made, however far it got */
export async function undoImport(
  { barePath, mainPath, workspace }: ImportJob,
  { git, fs }: ImportBackends
): Promise<void> {
  if (workspace) {
    await fs.remove(workspace.appPath);
    if (!workspace.existed) await fs.remove(workspace.path);
  }
  await fs.remove(mainPath);
  await git.removeBareRepo(barePath);
}

/** Register the imported app in jade.json, and its branch with its workspace */
export async function recordImport(
  { hub, app, defaultBranch, workspace }: ImportJob,
  { fs, config }: ImportBackends
): Promise<void> {
  await addAppToConfig(config, hub, app, defaultBranch === "main" ? undefined : defaultBranch);
  if (!workspace) return;
  const { name, path, branch } = workspace;
  // Only a workspace made by this import can get here with a mismatch: an
  // existing plain workspace was refused by `prepareImport`.
  if ((await recordAppBranch(path, name, app, branch, fs)) === "mismatch") {
    await writeWorkspaceMeta(path, { kind: "import", branches: { [app]: branch } }, fs);
  }
}
