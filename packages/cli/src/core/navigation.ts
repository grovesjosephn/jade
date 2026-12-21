import { resolve, relative, sep } from "path";
import type { Stage } from "./context.ts";

/**
 * Navigation: the places `jade list` shows and `jade switch` can go to.
 *
 * Commands never read the filesystem or git for this themselves. They ask a
 * `NavigationProvider` for targets, and each stage of the journey supplies its
 * own: the hub provider (core/navigation-hub.ts) lists a hub's workspaces,
 * and the pre-hub provider (core/navigation-standalone.ts) lists a clone's, or
 * a folder of clones', workspaces. Everything below is pure, so resolving a
 * target is testable without a repo.
 */

/**
 * - `default`: the checkout on each app's default branch (`main/` in a hub)
 * - `workspace`: a workspace jade made
 * - `unmanaged`: a worktree somebody made by hand, outside jade's layout; jade lists
 *   it and can switch to it but never changes or removes it
 */
type TargetKind = "default" | "workspace" | "unmanaged";

export interface NavigationApp {
  name: string;
  /** The app's worktree */
  path: string;
  /** null when HEAD is detached or couldn't be read */
  branch: string | null;
  detached: boolean;
  /** Short commit hash, known for detached worktrees listed by git */
  head?: string;
  /** Staged, unstaged or untracked changes */
  dirty: boolean;
}

export interface NavigationTarget {
  /** What you type after `jade switch` */
  name: string;
  /** Where the shell lands: a workspace's folder, or the one worktree of an unmanaged target */
  path: string;
  kind: TargetKind;
  apps: NavigationApp[];
}

export interface NavigationProvider {
  /** The stage of the journey this provider navigates */
  readonly stage: Exclude<Stage, "none">;
  /**
   * Identifies what is being navigated (the hub's path for a hub, the home
   * clone's path or the folder of clones before it), so state like "the
   * previous target" is kept per scope rather than shared between hubs.
   */
  readonly scope: string;
  listTargets(): Promise<NavigationTarget[]>;
}

export type TargetResolution =
  | { ok: true; target: NavigationTarget; app: NavigationApp | null; path: string }
  | { ok: false; error: string };

/** `^` is the default checkout, `-` the previous target */
const DEFAULT_SHORTCUT = "^";
const PREVIOUS_SHORTCUT = "-";

function describeNames(targets: NavigationTarget[]): string {
  return targets.length === 0 ? "none" : targets.map((t) => t.name).join(", ");
}

/**
 * Turn what the user typed into a place to go.
 *
 * - `<name>`: the target with that name
 * - `<name>/<app>`: one app's worktree inside it
 * - `^`: the default checkout (`main/` in a hub)
 * - `-`: the previous target (`previous` is its name, from the saved state)
 *
 * Shortcuts also take an app (`^/api`, `-/api`). An exact name wins over
 * splitting on `/`, so an unmanaged target whose branch has a slash in it
 * (`api@feature/x`) still resolves.
 */
export function resolveTarget(
  targets: NavigationTarget[],
  spec: string,
  previous: string | null = null
): TargetResolution {
  const byName = (name: string) => targets.find((t) => t.name === name);

  const alias = (name: string): TargetResolution | NavigationTarget => {
    if (name === DEFAULT_SHORTCUT) {
      const target = targets.find((t) => t.kind === "default");
      return target ?? { ok: false, error: `There is no default checkout to switch to. Targets: ${describeNames(targets)}` };
    }
    if (name === PREVIOUS_SHORTCUT) {
      if (!previous) return { ok: false, error: `There is no previous target yet. Targets: ${describeNames(targets)}` };
      const target = byName(previous);
      return target ?? { ok: false, error: `The previous target '${previous}' no longer exists. Targets: ${describeNames(targets)}` };
    }
    const target = byName(name);
    return target ?? { ok: false, error: `No target named '${name}'. Targets: ${describeNames(targets)}` };
  };

  const finish = (target: NavigationTarget): TargetResolution => ({ ok: true, target, app: null, path: target.path });

  // An exact name (or a bare shortcut) first.
  if (spec === DEFAULT_SHORTCUT || spec === PREVIOUS_SHORTCUT || byName(spec)) {
    const found = alias(spec);
    return "ok" in found ? found : finish(found);
  }

  const slash = spec.indexOf("/");
  if (slash <= 0 || slash === spec.length - 1) {
    const found = alias(spec);
    return "ok" in found ? found : finish(found);
  }

  const found = alias(spec.slice(0, slash));
  if ("ok" in found) return found;
  const appName = spec.slice(slash + 1);
  const app = found.apps.find((a) => a.name === appName);
  if (!app) {
    const names = found.apps.map((a) => a.name).join(", ") || "none";
    return { ok: false, error: `'${found.name}' has no app named '${appName}'. Apps: ${names}` };
  }
  return { ok: true, target: found, app, path: app.path };
}

/** The target (and app) a directory is inside, preferring the deepest match; null when it's in none */
export function locateTarget(
  targets: NavigationTarget[],
  cwd: string
): { target: NavigationTarget; app: NavigationApp | null } | null {
  const inside = (root: string) => {
    const rel = relative(resolve(root), resolve(cwd));
    return rel === "" || (!rel.startsWith("..") && !rel.startsWith(sep) && rel !== "..");
  };

  let best: { target: NavigationTarget; app: NavigationApp | null; depth: number } | null = null;
  for (const target of targets) {
    if (!inside(target.path)) continue;
    const depth = resolve(target.path).length;
    if (!best || depth > best.depth) {
      best = { target, app: target.apps.find((a) => inside(a.path)) ?? null, depth };
    }
  }
  return best && { target: best.target, app: best.app };
}

/**
 * Is `path` the worktree jade made for `app` in some workspace of the hub
 * (`<hub>/main/<app>` or `<hub>/workspace/<name>/<app>`)? Anything else git
 * lists for the app's bare repo was made by hand. `hubs` holds every spelling
 * of the hub's path (as given, and with symlinks resolved), since git reports
 * the resolved one. `workspaces` are the hub's (listWorktreeDirs): a worktree
 * inside a `workspace/<name>/` that is itself a checkout isn't jade's.
 */
export function isManagedWorktreePath(hubs: string[], app: string, path: string, workspaces: readonly string[]): boolean {
  for (const hub of hubs) {
    const parts = relative(resolve(hub), resolve(path)).split(sep);
    if (parts[0] === ".." || parts[0] === "") continue;
    if (parts.length === 2 && parts[0] === "main" && parts[1] === app && workspaces.includes("main")) return true;
    if (parts.length === 3 && parts[0] === "workspace" && parts[2] === app && workspaces.includes(parts[1]!)) return true;
  }
  return false;
}

/** The name an unmanaged worktree is listed and switched to by: `<app>@<branch>`, or `<app>@<short hash>` when detached */
export function unmanagedTargetName(app: string, worktree: { branch?: string; head?: string }): string {
  return `${app}@${worktree.branch ?? worktree.head?.slice(0, 7) ?? "detached"}`;
}
