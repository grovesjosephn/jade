import { dirname, resolve } from "path";
import type { FileSystemBackend } from "../adapters/fs-backend.ts";
import type { GitBackend } from "../adapters/git-backend.ts";
import type { GitDiscoveryBackend, ListedWorktree } from "../adapters/git-discovery.ts";
import type { Home, PreHubContext, StandaloneWorkspace } from "./context.ts";
import { isUsableName, placeStandaloneWorkspace, standaloneTargetState } from "./layout.ts";
import { readStandaloneMeta, writeWorkspaceMeta } from "./workspace-meta.ts";

/**
 * Workspaces before the hub (docs/design/journey.md): `jade new <name>` beside
 * the home clones it uses, at `<homes' parent>/<name>/<repo>/`, each app on a
 * new branch `<name>` from its home's default branch. The home clones are
 * never switched or touched: uncommitted work in them stays where it is.
 */

/** Which homes `jade new` uses, or that it has to ask */
export type HomeChoice =
  | { kind: "chosen"; homes: Home[] }
  /** Several homes and nothing said which: pick (never all of them by default) */
  | { kind: "ask"; homes: Home[] }
  | { kind: "error"; message: string };

/**
 * - `--apps a,b`: those homes, by directory name, from the homes in view.
 * - `-a`: every home in view.
 * - Inside a jade workspace: the homes of its apps.
 * - In a clone (solo or parallel): that clone.
 * - Otherwise (a folder of clones, or a clone among multi-repo workspaces): ask.
 */
export function chooseHomes(context: PreHubContext, opts: { apps?: string; all?: boolean }): HomeChoice {
  const byName = new Map(context.homes.map((h) => [h.name, h]));
  if (opts.apps !== undefined) {
    const requested = [...new Set(opts.apps.split(",").map((a) => a.trim()).filter(Boolean))];
    const unknown = requested.filter((a) => !byName.has(a));
    if (unknown.length > 0) {
      return {
        kind: "error",
        message: `Unknown repo(s): ${unknown.join(", ")}. Repos in view: ${context.homes.map((h) => h.name).join(", ") || "none"}`,
      };
    }
    if (requested.length === 0) return { kind: "error", message: "--apps names no repo" };
    return { kind: "chosen", homes: requested.map((a) => byName.get(a)!) };
  }
  if (opts.all) return { kind: "chosen", homes: context.homes };
  if (context.current) {
    const homes = context.homes.filter((h) => context.current!.apps.some((a) => a.home === h.path));
    if (homes.length > 0) return { kind: "chosen", homes };
  }
  if ((context.stage === "solo" || context.stage === "parallel") && context.currentHome) {
    const home = context.homes.find((h) => h.path === context.currentHome);
    if (home) return { kind: "chosen", homes: [home] };
  }
  return { kind: "ask", homes: context.homes };
}

interface StandaloneAppPlan {
  name: string;
  home: Home;
  /** `<workspace>/<name>` */
  path: string;
  /** Where a new branch starts: `--from`, else the home's default branch */
  startPoint: string;
}

export type StandalonePlan =
  | {
      ok: true;
      name: string;
      path: string;
      /** The directory is already one of jade's workspaces; the apps are added to it */
      existing: boolean;
      /** Apps to add */
      apps: StandaloneAppPlan[];
      /** Selected apps the workspace already has */
      present: string[];
    }
  | { ok: false; reason: string };

/**
 * Why a repo with no commits can't get a worktree, and the way out. A fresh
 * `git init` has a branch name but no commit, and every worktree starts from
 * a commit, so neither the default branch nor `--from` can help.
 */
export function noCommitsReason(repos: { name: string; path: string }[]): string {
  const names = repos.map((r) => r.name).join(", ");
  return (
    `${names} ${repos.length === 1 ? "has" : "have"} no commits yet, so there's nothing to branch from ` +
    `(a workspace's worktrees each start from a commit).\n` +
    `  Make a first commit, then run this again. For example:\n` +
    repos.map((r) => `    git -C ${r.path} commit --allow-empty -m "Initial commit"`).join("\n")
  );
}

/**
 * Everything that can refuse before anything is written: the name and place,
 * what already sits there (refused unless it carries jade's marker), and each
 * home's default branch (unless `--from` names the start point).
 */
export async function planStandaloneWorkspace(
  name: string,
  homes: Home[],
  opts: { from?: string },
  fs: FileSystemBackend
): Promise<StandalonePlan> {
  const placement = placeStandaloneWorkspace(name, homes.map((h) => h.path));
  if (!placement.ok) return { ok: false, reason: placement.reason };

  const state = await standaloneTargetState(placement.path, fs);
  if (state === "taken") {
    return {
      ok: false,
      reason: `${placement.path} already exists and isn't a jade workspace (it has no jade marker). Pick another name.`,
    };
  }

  const empty = homes.filter((h) => h.empty);
  if (empty.length > 0) return { ok: false, reason: noCommitsReason(empty) };

  const apps: StandaloneAppPlan[] = [];
  const present: string[] = [];
  const noDefault: string[] = [];
  for (const app of placement.apps) {
    const home = homes.find((h) => resolve(h.path) === app.home)!;
    if (state === "workspace" && (await fs.pathExists(app.path))) {
      present.push(app.name);
      continue;
    }
    const startPoint = opts.from ?? home.defaultBranch;
    if (!startPoint) {
      noDefault.push(home.path);
      continue;
    }
    apps.push({ name: app.name, home, path: app.path, startPoint });
  }

  if (noDefault.length > 0) {
    return {
      ok: false,
      reason:
        `Can't find the default branch of ${noDefault.join(", ")} (no origin/HEAD, main or master).\n` +
        `  Name the start point with --from <branch>.`,
    };
  }
  if (apps.length === 0) {
    return { ok: false, reason: `Workspace '${name}' already has ${present.join(", ")}` };
  }
  return { ok: true, name, path: placement.path, existing: state === "workspace", apps, present };
}

export type StandaloneAppResult =
  | {
      status: "added";
      name: string;
      path: string;
      branch: string;
      /** The branch already existed (locally or on origin) and was checked out as it is */
      existingBranch: boolean;
      startPoint: string;
      envCopied: boolean;
    }
  | { status: "failed"; name: string; path: string; error: string };

export interface StandaloneResult {
  path: string;
  results: StandaloneAppResult[];
  /** Nothing was added, and the directory this run made was removed again */
  rolledBack: boolean;
}

/**
 * Make (or add to) the workspace a plan describes. Each app gets a worktree of
 * its home on branch `<name>`: a new branch from the plan's start point, or
 * the existing branch when there is one. A branch git can't use as-is (say,
 * the one checked out in the home clone) is refused, never renamed. The
 * marker records each app added; a home's root `.env` is copied into its new
 * worktree when the worktree has none. If no app could be added, a directory
 * this run created is removed again (only while empty).
 */
export async function createStandaloneWorkspace(
  plan: Extract<StandalonePlan, { ok: true }>,
  git: GitBackend,
  fs: FileSystemBackend,
  onApp: (result: StandaloneAppResult) => void = () => {}
): Promise<StandaloneResult> {
  if (!plan.existing) await fs.mkdirp(plan.path);

  const results: StandaloneAppResult[] = [];
  for (const app of plan.apps) {
    let result: StandaloneAppResult;
    try {
      const existingBranch = (await git.listBranches(app.home.path)).includes(plan.name);
      const branch =
        (await git.worktreeAdd(app.home.path, app.path, plan.name, { from: app.startPoint, onConflict: "refuse" })) ?? plan.name;
      result = {
        status: "added",
        name: app.name,
        path: app.path,
        branch,
        existingBranch,
        startPoint: app.startPoint,
        envCopied: await copyHomeEnv(app.home.path, app.path, fs),
      };
    } catch (error) {
      result = { status: "failed", name: app.name, path: app.path, error: error instanceof Error ? error.message : String(error) };
    }
    results.push(result);
    onApp(result);
  }

  const added = results.filter((r) => r.status === "added");
  if (added.length === 0) {
    let rolledBack = false;
    if (!plan.existing) {
      try {
        await fs.removeEmptyDir(plan.path);
        rolledBack = true;
      } catch {
        // something else landed in it; leave it for the person to look at
      }
    }
    return { path: plan.path, results, rolledBack };
  }

  const meta = await readStandaloneMeta(plan.path, fs);
  await writeWorkspaceMeta(
    plan.path,
    {
      kind: "standalone",
      name: meta?.name ?? plan.name,
      branches: { ...(meta?.branches ?? {}), ...Object.fromEntries(added.map((r) => [r.name, r.branch])) },
    },
    fs
  );
  return { path: plan.path, results, rolledBack: false };
}

/** Copy `<home>/.env` into the worktree, unless the worktree already has one (a tracked .env, say) */
export async function copyHomeEnv(home: string, worktree: string, fs: FileSystemBackend): Promise<boolean> {
  const source = resolve(home, ".env");
  const dest = resolve(worktree, ".env");
  if (!(await fs.pathExists(source)) || (await fs.pathExists(dest))) return false;
  await fs.copyFile(source, dest);
  return true;
}

/** One app of a pre-hub workspace as `jade status` reports it */
interface StandaloneAppReport {
  name: string;
  path: string;
  /** Its worktree exists and belongs to a home */
  present: boolean;
  /** The home clone that owns the worktree; null when it's missing */
  home: string | null;
  /** The branch checked out now; null when detached or missing */
  branch: string | null;
  /** The branch the marker records */
  expectedBranch: string;
  detached: boolean;
  dirty: boolean;
}

export interface StandaloneWorkspaceReport {
  name: string;
  path: string;
  current: boolean;
  apps: StandaloneAppReport[];
}

/**
 * The context's workspaces with what git says about each app now: the branch
 * checked out (from each home's `git worktree list`) and whether it has
 * uncommitted changes. Read-only, through the discovery backend.
 */
export async function describeStandaloneWorkspaces(
  context: PreHubContext,
  discovery: GitDiscoveryBackend
): Promise<StandaloneWorkspaceReport[]> {
  const listed = new Map<string, ListedWorktree>();
  for (const home of context.homes) {
    for (const wt of await discovery.listWorktrees(home.path)) listed.set(wt.path, wt);
  }
  return Promise.all(
    context.workspaces.map(async (w) => ({
      name: w.name,
      path: w.path,
      current: context.current?.path === w.path,
      apps: await Promise.all(
        w.apps.map(async (a): Promise<StandaloneAppReport> => {
          const wt = a.home ? listed.get(a.path) : undefined;
          return {
            name: a.name,
            path: a.path,
            present: a.home !== null,
            home: a.home,
            branch: wt?.branch ?? null,
            expectedBranch: a.branch,
            detached: wt !== undefined && wt.branch === null,
            dirty: a.home ? await discovery.isDirty(a.path) : false,
          };
        })
      ),
    }))
  );
}

/**
 * The pre-hub workspace `jade workspace remove <name>` may remove: one of the
 * context's workspaces by name, or a directory beside the homes that still
 * carries jade's marker though none of its worktrees are left (its apps then
 * have no home). A directory without the marker is refused: jade only removes
 * what it made.
 */
export async function findStandaloneWorkspaceToRemove(
  context: PreHubContext,
  name: string,
  fs: FileSystemBackend
): Promise<{ ok: true; workspace: StandaloneWorkspace } | { ok: false; reason: string }> {
  const known = context.workspaces.find((w) => w.name === name);
  if (known) return { ok: true, workspace: known };

  const available = context.workspaces.map((w) => w.name).join(", ") || "none";
  if (isUsableName(name)) {
    for (const parent of new Set(context.homes.map((h) => dirname(h.path)))) {
      const path = resolve(parent, name);
      if (!(await fs.pathExists(path))) continue;
      const meta = await readStandaloneMeta(path, fs);
      if (!meta) {
        return {
          ok: false,
          reason: `${path} isn't a jade workspace (it has no jade marker), so jade won't remove it. Workspaces: ${available}`,
        };
      }
      const apps = Object.entries(meta.branches).map(([app, branch]) => ({ name: app, path: resolve(path, app), branch, home: null }));
      return { ok: true, workspace: { name: meta.name ?? name, path, apps } };
    }
  }
  return { ok: false, reason: `Workspace '${name}' not found. Workspaces: ${available}` };
}
