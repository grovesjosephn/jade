import { relative, resolve, sep } from "path";
import type { FileSystemBackend } from "../adapters/fs-backend.ts";
import type { GitBackend } from "../adapters/git/backend.ts";
import type { GitDiscoveryBackend } from "../adapters/git/discovery.ts";
import type { CheckoutState, MoveWorkBackend } from "../adapters/git/move-work.ts";
import type { Home, PreHubContext } from "./context.ts";
import { copyEnvFromWorktree } from "./env.ts";
import { currentHubWorkspace, findUnmanagedCheckout, insideUnmanaged, listBareRepos } from "./hub-scan.ts";
import { getBarePath, getWorkspacePath } from "./layout.ts";
import { placeStandaloneWorkspace, standaloneTargetState } from "./standalone-placement.ts";
import { recordWorkspaceApps } from "./workspace-apps.ts";
import { writeWorkspaceMeta } from "./workspace-meta.ts";
import { copyHomeEnv } from "./workspace-standalone.ts";
import { diagnostics, reasonOf, type JadeDiagnostic } from "./diagnostics.ts";
import { inWork } from "../runtime/run-context.ts";

/**
 * `jade fork <name>` (docs/design/journey.md, "The verbs"): a new workspace
 * whose apps start where the current ones are, each on a new branch `<name>`
 * at its source's HEAD commit, with the uncommitted work moved across. The
 * sources end clean, on the branch they were on.
 *
 * The source is the checkout the person is working in: the apps of the
 * current workspace (a hub's `main/` or `workspace/<x>/`, or a pre-hub jade
 * workspace), or the clone (or hand-made worktree) the current directory is
 * in.
 */

/** One app to fork */
interface ForkApp {
  name: string;
  /** The checkout whose HEAD and uncommitted work the fork takes */
  source: string;
  /** The repo that owns both worktrees: the home clone, or `.bare/<app>` in a hub */
  repo: string;
  /** Where the new worktree goes */
  dest: string;
  /** Before the hub: the home clone, whose root `.env` is used when the source has none */
  home: string | null;
}

export interface ForkPlan {
  name: string;
  /** Where the new workspace goes */
  path: string;
  apps: ForkApp[];
  target: { kind: "standalone" } | { kind: "hub"; hub: string; hubApps: string[] };
}

/** Which apps a fork takes, or that it has to ask */
export type ForkChoice =
  | { kind: "chosen"; apps: { name: string; source: string; home: Home }[] }
  | { kind: "ask"; apps: { name: string; source: string; home: Home }[] }
  | { kind: "error"; message: string };

function parseApps(raw: string): string[] {
  return [...new Set(raw.split(",").map((a) => a.trim()).filter(Boolean))];
}

/**
 * Before the hub:
 *
 * - Inside a jade workspace: its apps (each one's worktree is the source).
 * - Inside a clone, or a worktree of one: that checkout.
 * - Otherwise (a folder of clones): ask, or `--apps` / `-a`.
 *
 * `--apps` picks by name from the same pool: the current workspace's apps
 * inside one, otherwise the homes in view (the one the current directory is
 * in counts from the checkout it's in).
 */
export async function chooseForkApps(
  context: PreHubContext,
  cwd: string,
  opts: { apps?: string; all?: boolean },
  discovery: GitDiscoveryBackend
): Promise<ForkChoice> {
  const homeByPath = new Map(context.homes.map((h) => [h.path, h]));

  let pool: { name: string; source: string; home: Home }[];
  if (context.current) {
    pool = context.current.apps
      .filter((a) => a.home !== null && homeByPath.has(a.home))
      .map((a) => ({ name: a.name, source: a.path, home: homeByPath.get(a.home!)! }));
    if (pool.length === 0) {
      return { kind: "error", message: `Workspace '${context.current.name}' has no apps left to fork from` };
    }
  } else {
    const location = await discovery.classify(cwd);
    const here = location.kind === "clone" || location.kind === "worktree" ? location.root : null;
    pool = context.homes.map((h) => ({
      name: h.name,
      source: h.path === context.currentHome && here ? here : h.path,
      home: h,
    }));
  }

  if (opts.apps !== undefined) {
    const requested = parseApps(opts.apps);
    if (requested.length === 0) return { kind: "error", message: "--apps names no repo" };
    const unknown = requested.filter((a) => !pool.some((p) => p.name === a));
    if (unknown.length > 0) {
      return {
        kind: "error",
        message: `Unknown repo(s): ${unknown.join(", ")}. Repos to fork from: ${pool.map((p) => p.name).join(", ") || "none"}`,
      };
    }
    return { kind: "chosen", apps: pool.filter((p) => requested.includes(p.name)) };
  }
  if (opts.all || context.current) return { kind: "chosen", apps: pool };
  if (context.currentHome) {
    const mine = pool.filter((p) => p.home.path === context.currentHome);
    if (mine.length > 0) return { kind: "chosen", apps: mine };
  }
  return { kind: "ask", apps: pool };
}

/** Place a pre-hub fork beside the homes; refuses a directory that already exists */
export async function planStandaloneFork(
  name: string,
  apps: { name: string; source: string; home: Home }[],
  fs: FileSystemBackend
): Promise<{ ok: true; plan: ForkPlan } | { ok: false; reason: string }> {
  const placement = placeStandaloneWorkspace(name, apps.map((a) => a.home.path));
  if (!placement.ok) return { ok: false, reason: placement.reason };
  if ((await standaloneTargetState(placement.path, fs)) !== "free") {
    return { ok: false, reason: `${placement.path} already exists. A fork makes a new workspace; pick another name.` };
  }
  return {
    ok: true,
    plan: {
      name,
      path: placement.path,
      target: { kind: "standalone" },
      apps: placement.apps.map((p) => {
        const app = apps.find((a) => resolve(a.home.path) === p.home)!;
        return { name: p.name, source: app.source, repo: app.home.path, dest: p.path, home: app.home.path };
      }),
    },
  };
}

/**
 * In a hub: apps of the workspace the current directory is in, forked into
 * `workspace/<name>/`. From a feature workspace, all of its apps; from
 * `main/`, which holds every app of the hub, the person picks (as `jade new`
 * asks), unless `-a` or `--apps` says. `--apps` narrows either.
 */
export async function planHubFork(
  hub: string,
  cwd: string,
  name: string,
  opts: { apps?: string; all?: boolean },
  fs: FileSystemBackend
): Promise<{ ok: true; plan: ForkPlan } | { ok: "ask"; apps: string[] } | { ok: false; reason: string }> {
  const current = await currentHubWorkspace(hub, cwd, fs);
  if (!current) {
    const checkout = await findUnmanagedCheckout(hub, cwd, fs);
    if (checkout) return { ok: false, reason: insideUnmanaged(checkout, `Run 'jade fork' inside the workspace to fork from.`) };
    return {
      ok: false,
      reason: `Run 'jade fork' inside the workspace to fork from (main/ or workspace/<name>/), not at the hub's top level.`,
    };
  }
  if (name === "main") return { ok: false, reason: `'main' is the default workspace; pick another name` };
  if (name === current) return { ok: false, reason: `You're already in '${name}'; pick a new name for the fork` };

  const path = getWorkspacePath(hub, name);
  if (await fs.pathExists(path)) {
    return { ok: false, reason: `Workspace '${name}' already exists. A fork makes a new workspace; pick another name.` };
  }

  const hubApps = await listBareRepos(hub, fs);
  const currentPath = getWorkspacePath(hub, current);
  const present: string[] = [];
  for (const app of hubApps) {
    if (await fs.pathExists(resolve(currentPath, app))) present.push(app);
  }
  present.sort();

  let selected = present;
  if (opts.apps !== undefined) {
    const requested = parseApps(opts.apps);
    if (requested.length === 0) return { ok: false, reason: "--apps names no app" };
    const unknown = requested.filter((a) => !present.includes(a));
    if (unknown.length > 0) {
      return { ok: false, reason: `Not in workspace '${current}': ${unknown.join(", ")}. Apps here: ${present.join(", ") || "none"}` };
    }
    selected = requested;
  }
  if (selected.length === 0) return { ok: false, reason: `Workspace '${current}' has no apps to fork` };
  if (current === "main" && opts.apps === undefined && !opts.all) return { ok: "ask", apps: present };

  return {
    ok: true,
    plan: {
      name,
      path,
      target: { kind: "hub", hub, hubApps },
      apps: selected.map((app) => ({
        name: app,
        source: resolve(currentPath, app),
        repo: resolve(getBarePath(hub), app),
        dest: resolve(path, app),
        home: null,
      })),
    },
  };
}

/** What happened to one app's uncommitted work */
type MovedWork =
  /** The source had nothing uncommitted */
  | { kind: "clean" }
  /** Moved; `leftovers` is what git wouldn't stash (nested repos) and stays in the source */
  | { kind: "moved"; leftovers: string[] }
  /** Couldn't be applied in the new worktree, and was put back in the source */
  | { kind: "restored"; error: string }
  /** Couldn't be applied in either place; it's still in `git stash list` as `stash` */
  | { kind: "stashed"; stash: string; error: string }
  /** Stashing failed before or after Git saved the work. Check both source and stash. */
  | { kind: "not-moved"; error: string };

export interface ForkedApp {
  name: string;
  source: string;
  dest: string;
  branch: string;
  /** The source's branch; null when its HEAD was detached */
  fromBranch: string | null;
  head: string;
  work: MovedWork;
  envCopied: boolean;
}

export type ForkResult =
  | { ok: true; path: string; apps: ForkedApp[] }
  /**
   * The sources are as they were. `undone` is false only when a worktree made
   * before the failure couldn't be removed again.
   */
  /** `diagnostics`: the preflight's refusals, when that's where it stopped */
  | { ok: false; reason: string; undone: boolean; diagnostics?: JadeDiagnostic[] };

/**
 * Carry out a fork plan:
 *
 * 1. Check every source first: refuse one mid-merge (or rebase, …) and a
 *    branch `<name>` that already exists in its repo, before anything is made.
 * 2. Make every worktree, on new branch `<name>` at its source's HEAD commit,
 *    and check it really is at that commit. If one fails, the ones already made
 *    are removed again (they're clean), with their branches, and the sources
 *    are untouched.
 * 3. Record the workspace (marker or hub metadata).
 * 4. Move each source's uncommitted work across (adapters/git/move-work.ts).
 *    The same commit on both sides means it applies cleanly; if it doesn't,
 *    it goes back to the source, and failing that stays in the stash list.
 * 5. Copy `.env` from the source worktree where the new worktree has none
 *    (falling back to the home clone, or the hub's stored copy).
 */
export async function forkWorkspace(
  plan: ForkPlan,
  git: GitBackend,
  mover: MoveWorkBackend,
  fs: FileSystemBackend,
  onApp: (app: ForkedApp) => void = () => {}
): Promise<ForkResult> {
  // 1. Preflight, all apps before any change.
  const states = new Map<string, CheckoutState>();
  const problems: JadeDiagnostic[] = [];
  const empty: { name: string; path: string }[] = [];
  for (const app of plan.apps) {
    let state: CheckoutState;
    try {
      state = await inWork({ app: app.name }, () => mover.inspect(app.source));
    } catch (error) {
      problems.push(diagnostics.JADE_E004({ app: app.name, path: app.source, error: message(error) }));
      continue;
    }
    states.set(app.name, state);
    if (state.head === null) {
      empty.push({ name: app.name, path: app.source });
      continue;
    }
    if (state.operation) problems.push(diagnostics.JADE_E002({ app: app.name, operation: state.operation, path: app.source }));
    if ((await inWork({ app: app.name }, () => git.listBranches(app.repo))).includes(plan.name)) {
      problems.push(diagnostics.JADE_E003({ app: app.name, branch: plan.name }));
    }
  }
  if (empty.length > 0) problems.push(diagnostics.JADE_E001({ repos: empty }));
  if (problems.length > 0) {
    return { ok: false, reason: problems.map(reasonOf).join("\n"), undone: true, diagnostics: problems };
  }

  // 2. Worktrees, rolled back together if any fails.
  await fs.mkdirp(plan.path);
  const made: ForkApp[] = [];
  for (const app of plan.apps) {
    const state = states.get(app.name)!;
    const from = state.head!; // preflight refused every app without a commit
    try {
      await inWork({ workspace: plan.name, app: app.name }, async () => {
        await git.worktreeAdd(app.repo, app.dest, plan.name, { from, onConflict: "refuse" });
        made.push(app);
        const head = (await mover.inspect(app.dest)).head;
        if (head !== from) {
          throw new Error(`the new worktree is at ${head?.slice(0, 7) ?? "no commit"}, not ${from.slice(0, 7)}`);
        }
      });
    } catch (error) {
      const undone = await rollBack(plan, made, git, fs);
      return { ok: false, reason: `${app.name}: couldn't make the worktree (${message(error)})`, undone };
    }
  }

  // 3. Record the workspace before moving work, so it's recognisable (and removable) whatever happens next.
  const branches = Object.fromEntries(plan.apps.map((a) => [a.name, plan.name]));
  if (plan.target.kind === "standalone") {
    await writeWorkspaceMeta(plan.path, { kind: "standalone", name: plan.name, branches }, fs);
  } else {
    await recordWorkspaceApps(plan.path, plan.name, false, plan.apps.map((a) => a.name), [], branches, plan.target.hubApps, fs);
  }

  // 4 and 5, per app.
  const results: ForkedApp[] = [];
  for (const app of plan.apps) {
    const state = states.get(app.name)!;
    const work = state.dirty
      ? await inWork({ workspace: plan.name, app: app.name }, () => moveWork(app, plan.name, mover))
      : ({ kind: "clean" } as const);
    // .env comes from the worktree forked from (moved untracked ones are already there).
    let envCopied = false;
    try {
      const { target } = plan;
      envCopied = await inWork({ workspace: plan.name, app: app.name }, async () =>
        target.kind === "hub"
          ? (await copyEnvFromWorktree(target.hub, app.name, app.source, app.dest, fs)).length > 0
          : (await copyHomeEnv(app.source, app.dest, fs)) || (await copyHomeEnv(app.home!, app.dest, fs))
      );
    } catch {
      // a missing .env is never a reason to fail the fork
    }
    const result: ForkedApp = {
      name: app.name,
      source: app.source,
      dest: app.dest,
      branch: plan.name,
      fromBranch: state.branch,
      head: state.head!,
      work,
      envCopied,
    };
    results.push(result);
    onApp(result);
  }
  return { ok: true, path: plan.path, apps: results };
}

async function moveWork(app: ForkApp, name: string, mover: MoveWorkBackend): Promise<MovedWork> {
  let stash: string | null;
  try {
    stash = await mover.stashAll(app.source, `jade fork ${name}: work moved to ${app.dest}`);
  } catch (error) {
    return { kind: "not-moved", error: message(error) };
  }
  if (!stash) return { kind: "moved", leftovers: await mover.leftovers(app.source).catch(() => []) };

  try {
    await mover.applyStash(app.dest, stash);
  } catch (error) {
    try {
      await mover.applyStash(app.source, stash);
    } catch {
      return { kind: "stashed", stash, error: message(error) };
    }
    await dropAppliedStash(mover, app.source, stash);
    return { kind: "restored", error: message(error) };
  }
  await dropAppliedStash(mover, app.source, stash);
  return { kind: "moved", leftovers: await mover.leftovers(app.source).catch(() => []) };
}

async function dropAppliedStash(mover: MoveWorkBackend, source: string, stash: string): Promise<void> {
  try {
    await mover.dropStash(source, stash);
  } catch {
    // Cleanup cannot change whether the work was moved or restored.
  }
}

/** Remove the worktrees a failed fork made (and their new branches), then its directory if empty */
async function rollBack(plan: ForkPlan, made: ForkApp[], git: GitBackend, fs: FileSystemBackend): Promise<boolean> {
  let clean = true;
  for (const app of made) {
    try {
      await inWork({ workspace: plan.name, app: app.name }, async () => {
        await git.worktreeRemove(app.repo, app.dest);
        await git.deleteBranch(app.repo, plan.name, true);
      });
    } catch {
      clean = false;
    }
  }
  try {
    await fs.removeEmptyDir(plan.path);
  } catch {
    clean = false;
  }
  return clean;
}

/**
 * Where to land after a fork: the same place in the new workspace as `cwd`
 * was in its source (`api/src` in the source → `api/src` in the fork), or the
 * workspace root when `cwd` wasn't inside a forked app.
 */
export function forkLanding(result: { path: string; apps: { source: string; dest: string }[] }, cwd: string): string {
  const here = resolve(cwd);
  for (const app of result.apps) {
    const source = resolve(app.source);
    if (here === source || here.startsWith(source + sep)) return resolve(app.dest, relative(source, here));
  }
  return result.path;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
