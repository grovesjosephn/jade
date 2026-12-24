import { resolve } from "path";
import type { FileSystemBackend } from "../adapters/fs-backend.ts";
import type { GitBackend, WorktreeStatus } from "../adapters/git/backend.ts";
import { inWork } from "../runtime/run-context.ts";
import type { JadeConfig } from "./config.ts";
import { repairEnv } from "./env.ts";
import { type AppReport, type Attention, buildAttention, collectApps } from "./health.ts";
import { getBarePath } from "./layout.ts";
import { planAdoption, writeAdoption } from "./workspace-adopt.ts";
import { readWorkspaceMeta, type WorkspaceMeta } from "./workspace-meta.ts";
import { resolveWorkspace, type ResolvedWorkspace } from "./workspace.ts";

/**
 * What `jade doctor` and the MCP server's `jade_doctor` check and fix.
 * `repairs` hands out one fix at a time, for the command, which has to stop
 * between two of them; `doctorWorkspace` runs them all.
 */

export type FixOutcome =
  | { status: "fixed"; detail: string }
  | { status: "would-fix"; detail: string }
  | { status: "skipped"; detail: string };

export interface DoctorEntry {
  workspace: string;
  /** The pre-0.4 name for `workspace`, kept so older readers keep working. */
  group: string;
  app: string;
  kind: Attention["kind"] | "adopt";
  message: string;
  outcome: FixOutcome;
}

interface FixContext {
  hub: string;
  workspace: ResolvedWorkspace;
  git: GitBackend;
  fs: FileSystemBackend;
  dryRun: boolean;
  addMissing: boolean;
}

/**
 * Put a detached app, or a drifted app in `main`, back on the branch its
 * workspace expects.
 *
 * Refuses when the checkout would abandon something: uncommitted changes, an
 * unfinished rebase or merge, or commits on no branch. Also refuses when the
 * target branch is gone, or is checked out in another worktree, which is
 * usually *why* the app drifted.
 */
async function fixBranch(ctx: FixContext, app: AppReport): Promise<FixOutcome> {
  const target = app.expectedBranch;
  if (!target) return { status: "skipped", detail: "no expected branch for this workspace" };

  if (app.tree && !app.tree.clean) {
    return {
      status: "skipped",
      detail: `uncommitted changes; commit or stash, then: jade checkout ${target} --app ${app.name}`,
    };
  }

  const bareRepoPath = resolve(getBarePath(ctx.hub), app.name);
  const holder = (await ctx.git.worktreeList(bareRepoPath)).find(
    (wt) => wt.branch === target && resolve(wt.path) !== resolve(app.path)
  );
  if (holder) return heldElsewhere(target, holder.path);

  const { operation, unreachable } = await ctx.git.checkoutHazard(app.path);
  if (operation) {
    return { status: "skipped", detail: `${operation} in progress; finish or abort it in ${app.path} first` };
  }
  if (app.detached && unreachable > 0) {
    return {
      status: "skipped",
      detail:
        `${unreachable} commit${unreachable === 1 ? " is" : "s are"} on no branch; ` +
        `keep ${unreachable === 1 ? "it" : "them"} with: git -C ${app.path} branch <name>, then run doctor again`,
    };
  }

  // Without the branch, `git checkout <target>` could take a directory or tag of that name and still succeed.
  if (!(await ctx.git.listBranches(bareRepoPath)).includes(target)) {
    return { status: "skipped", detail: `no branch '${target}'; create it with: git -C ${app.path} switch -c ${target}` };
  }

  if (ctx.dryRun) return { status: "would-fix", detail: `checkout ${target}` };
  let failure: unknown;
  try {
    await ctx.git.checkout(app.path, target);
  } catch (error) {
    failure = error;
  }
  // Git can switch and then fail (a post-checkout hook, say), so go by where the worktree is now.
  const [branch, tree] = await Promise.all([ctx.git.currentBranch(app.path), ctx.git.status(app.path)]).catch(
    () => [null, null] as const
  );
  if (branch === target && (!failure || isClean(tree))) return { status: "fixed", detail: `checked out ${target}` };
  if (!failure) return { status: "skipped", detail: `could not confirm that ${target} is checked out` };
  return {
    status: "skipped",
    detail:
      branch === target
        ? `checked out ${target}, but git reported a failure; check it: ${failure}`
        : `checkout ${target} failed: ${failure}`,
  };
}

function heldElsewhere(branch: string, path: string): FixOutcome {
  return { status: "skipped", detail: `'${branch}' is checked out at ${path}; free it there first` };
}

function isClean(tree: WorktreeStatus): boolean {
  return tree.staged + tree.unstaged + tree.untracked === 0;
}

async function fixMissingWorktree(ctx: FixContext, app: AppReport): Promise<FixOutcome> {
  const branch = app.expectedBranch ?? ctx.workspace.name;
  if (!ctx.addMissing) {
    return { status: "skipped", detail: `pass --add-missing, or: jade new ${ctx.workspace.name} --apps ${app.name}` };
  }
  const bareRepoPath = resolve(getBarePath(ctx.hub), app.name);
  const findRegistered = async () => {
    const trees = await ctx.git.worktreeList(bareRepoPath);
    return { trees, here: trees.find((wt) => resolve(wt.path) === resolve(app.path)) };
  };
  const { trees, here } = await findRegistered();
  // Deleted by hand: git refuses to add at a path it still has registered.
  if (here) {
    return {
      status: "skipped",
      detail: `its directory is gone but git still has it registered; clear that with: git -C ${bareRepoPath} worktree prune`,
    };
  }
  // Elsewhere a taken branch gets a suffixed name, but `main` would only report that as drift.
  const holder = trees.find((wt) => wt.branch === branch);
  if (holder && ctx.workspace.isMain) return heldElsewhere(branch, holder.path);
  if (ctx.dryRun) {
    return {
      status: "would-fix",
      detail: `add worktree on ${holder ? `a new branch from ${branch} (${branch} is taken)` : branch}`,
    };
  }

  let actual: string | undefined;
  try {
    actual = await ctx.git.worktreeAdd(
      bareRepoPath,
      app.path,
      branch,
      ctx.workspace.isMain ? { onConflict: "refuse" } : undefined
    );
  } catch (error) {
    // Git can add the worktree and then fail (a post-checkout hook, say).
    const added = (await findRegistered().catch(() => null))?.here;
    if (!added) return { status: "skipped", detail: `could not add worktree: ${error}` };
    const tree = await ctx.git.status(app.path).catch(() => null);
    if (!tree || !isClean(tree)) {
      return { status: "skipped", detail: `added worktree on ${added.branch}, but git reported a failure; check it: ${error}` };
    }
    actual = added.branch;
  }
  const detail =
    actual && actual !== branch ? `added worktree on ${actual} (${branch} was taken)` : `added worktree on ${branch}`;
  try {
    await repairEnv(ctx.hub, app.name, app.path, ctx.fs, { overwrite: true });
  } catch (error) {
    return { status: "skipped", detail: `${detail}, but could not copy .env: ${error}` };
  }
  return { status: "fixed", detail };
}

async function fixMissingEnv(ctx: FixContext, app: AppReport): Promise<FixOutcome> {
  if (ctx.dryRun) return { status: "would-fix", detail: "copy .env" };
  await repairEnv(ctx.hub, app.name, app.path, ctx.fs, { overwrite: false });
  return (await ctx.fs.pathExists(resolve(app.path, ".env")))
    ? { status: "fixed", detail: "copied .env" }
    : { status: "skipped", detail: "could not copy .env" };
}

/** A workspace made before subset metadata existed expects every app; `--adopt` records the ones it holds. */
async function adoptWorkspace(
  workspace: ResolvedWorkspace,
  fs: FileSystemBackend,
  dryRun: boolean
): Promise<{ meta: WorkspaceMeta | null; entries: DoctorEntry[] }> {
  const adoption = await planAdoption(workspace, fs);
  if (!adoption.ok) return { meta: await readWorkspaceMeta(workspace.path, fs), entries: [] };

  const kept = Object.keys(adoption.meta.branches).length;
  const subset = `${kept} app${kept === 1 ? "" : "s"} as the workspace's subset (.jade-group.json)`;
  let outcome: FixOutcome = { status: "would-fix", detail: `record ${subset}` };
  // Even if recording fails, diagnose against the subset: --add-missing must
  // not create the worktrees the user just asked to leave out.
  let meta: WorkspaceMeta = adoption.meta;
  if (!dryRun) {
    outcome = { status: "fixed", detail: `recorded ${subset}` };
    try {
      await writeAdoption(workspace, adoption, fs);
    } catch (error) {
      // The write can land before it fails, or another command can have recorded its own.
      const recorded = await readWorkspaceMeta(workspace.path, fs);
      if (!Bun.deepEquals(recorded, adoption.meta)) {
        outcome = { status: "skipped", detail: `could not record ${subset}: ${error}` };
      }
      meta = recorded ?? meta;
    }
  }
  return {
    meta,
    entries: [
      {
        workspace: workspace.name,
        group: workspace.name,
        app: "(workspace)",
        kind: "adopt",
        message: `holds ${kept} of ${adoption.total} apps; the rest are reported missing`,
        outcome,
      },
    ],
  };
}

type Finding = { app: AppReport; item: Attention };

/** What doctor acts on in one workspace. Only reads. */
async function findProblems(ctx: FixContext, config: JadeConfig, meta: WorkspaceMeta | null): Promise<Finding[]> {
  const apps = await collectApps(ctx.hub, ctx.workspace, ctx.git, ctx.fs, config, meta, true);
  return (
    buildAttention(ctx.workspace, apps)
      // Not publishing yet, or a branch that's behind the default one, is a
      // choice or a fact, not a fault doctor should keep failing on.
      .filter((item) => item.kind !== "unpublished" && item.kind !== "behind-default")
      .map((item) => ({ app: apps.find((a) => a.name === item.app)!, item }))
  );
}

/**
 * Apply one safe fix. Each attention kind maps to a direct function call: the
 * `fix` strings `jade status --json` prints are for humans, not something to
 * shell out. Never rejects, so one app can't hide what was done for the others.
 */
async function fixProblem(ctx: FixContext, { app, item }: Finding): Promise<DoctorEntry> {
  const fix = async (): Promise<FixOutcome> => {
    switch (item.kind) {
      case "branch-drift":
      case "detached-head":
        return fixBranch(ctx, app);
      case "missing-worktree":
        return fixMissingWorktree(ctx, app);
      case "missing-env":
        return fixMissingEnv(ctx, app);
      case "origin-mismatch":
        // Which remote is right is the user's call; doctor only points at it.
        return { status: "skipped", detail: `check the remote by hand: git remote -v in .bare/${item.app}` };
      default:
        return { status: "skipped", detail: "inspect the worktree by hand" };
    }
  };
  const workspace = ctx.workspace.name;
  const outcome = await inWork({ workspace, app: item.app }, fix).catch(
    (error): FixOutcome => ({ status: "skipped", detail: `could not fix: ${error}` })
  );
  return { workspace, group: workspace, app: item.app, kind: item.kind, message: item.message, outcome };
}

export interface DoctorOptions {
  dryRun: boolean;
  addMissing: boolean;
  adopt?: boolean;
}

/**
 * Diagnose one workspace, yielding what to do about it one repair at a time.
 * Everything that writes is in a yielded repair (none of them writes in a dry
 * run); the generator itself only reads. So a caller can let a started repair
 * finish and still stop before the next one.
 */
export async function* repairs(
  hub: string,
  workspaceName: string,
  git: GitBackend,
  fs: FileSystemBackend,
  config: JadeConfig,
  opts: DoctorOptions
): AsyncGenerator<() => Promise<DoctorEntry[]>, void> {
  const workspace = await resolveWorkspace(hub, workspaceName, fs);
  const ctx: FixContext = { hub, workspace, git, fs, dryRun: opts.dryRun, addMissing: opts.addMissing };
  let meta: WorkspaceMeta | null = null;
  if (opts.adopt) {
    yield async () => {
      const adopted = await adoptWorkspace(workspace, fs, opts.dryRun);
      meta = adopted.meta;
      return adopted.entries;
    };
  } else {
    meta = await readWorkspaceMeta(workspace.path, fs);
  }
  for (const finding of await findProblems(ctx, config, meta)) yield async () => [await fixProblem(ctx, finding)];
}

/** Diagnose one workspace and apply the safe fixes. */
export async function doctorWorkspace(...args: Parameters<typeof repairs>): Promise<DoctorEntry[]> {
  const entries: DoctorEntry[] = [];
  for await (const repair of repairs(...args)) entries.push(...(await repair()));
  return entries;
}

/** What `jade doctor --json` prints and `jade_doctor` returns; `root` and `groups` are the pre-0.4 names */
export interface DoctorReport {
  hub: string;
  root: string;
  workspaces: string[];
  groups: string[];
  dryRun: boolean;
  entries: DoctorEntry[];
}

/**
 * The workspaces to check: the one named, else the one we're in, else all.
 * A list, or the name that isn't a workspace.
 */
export function doctorTargets(
  available: string[],
  explicit: string | undefined,
  current: string | null
): { workspaces: string[] } | { unknown: string } {
  const target = explicit || current;
  if (!target) return { workspaces: available };
  return available.includes(target) ? { workspaces: [target] } : { unknown: target };
}

export function doctorReport(hub: string, workspaces: string[], dryRun: boolean, entries: DoctorEntry[]): DoctorReport {
  return { hub, root: hub, workspaces, groups: workspaces, dryRun, entries };
}
