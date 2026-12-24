import { realpath } from "fs/promises";
import { resolve } from "path";
import { type FileSystemBackend, realFileSystemBackend } from "../adapters/fs-backend.ts";
import { type GitBackend, type WorktreeStatus, realGitBackend } from "../adapters/git/backend.ts";
import { type GitDiscoveryBackend, realGitDiscoveryBackend } from "../adapters/git/discovery.ts";
import { type WorktreeLister, realWorktreeLister } from "../adapters/git/worktree-lister.ts";
import { getAppNames, readConfig } from "./config.ts";
import { resolveLocation } from "./context.ts";
import { getBarePath, getWorkspacePath } from "./layout.ts";
import { listBareRepos, listWorktreeDirs } from "./hub-scan.ts";
import {
  type NavigationApp,
  type NavigationProvider,
  type NavigationTarget,
  isManagedWorktreePath,
  unmanagedTargetName,
} from "./navigation.ts";
import { createStandaloneNavigation } from "./navigation-standalone.ts";
import { inWork } from "../runtime/run-context.ts";

export interface HubNavigationDeps {
  /** Restrict listing to these exact app names. */
  apps?: readonly string[];
  git?: GitBackend;
  fs?: FileSystemBackend;
  /** `git worktree list --porcelain` for a bare repo, keeping detached entries */
  listWorktrees?: WorktreeLister;
  /** Resolves symlinks in a path; git reports resolved paths */
  realpath?: (path: string) => Promise<string>;
  /** Read-only git for working out the stage when there's no hub */
  discovery?: GitDiscoveryBackend;
}

/** Apps in jade.json order (the order they were added), then any other bare repo alphabetically */
async function orderedApps(hub: string, fs: FileSystemBackend): Promise<string[]> {
  let configured: string[] = [];
  try {
    configured = getAppNames(await readConfig(hub));
  } catch {
    // a broken jade.json shouldn't stop navigation; fall back to the bare repos
  }
  const bare = await listBareRepos(hub, fs);
  const names: string[] = [];
  for (const name of [...configured.filter((n) => bare.includes(n)), ...bare.slice().sort()]) {
    if (!names.includes(name)) names.push(name);
  }
  return names;
}

/**
 * Navigation for a hub: its workspaces (`main` is the default checkout), then
 * the worktrees of any `.bare/<app>` that live outside the hub's layout.
 */
function createHubNavigation(hub: string, deps: HubNavigationDeps = {}): NavigationProvider {
  const git = deps.git ?? realGitBackend;
  const fs = deps.fs ?? realFileSystemBackend;
  const listWorktrees = deps.listWorktrees ?? realWorktreeLister;
  const real = deps.realpath ?? realpath;
  const hubPath = resolve(hub);

  const isDirty = (s: WorktreeStatus) => s.staged + s.unstaged + s.untracked > 0;
  // unreadable counts as clean; the branch column shows it's unreadable
  const readDirty = (path: string) => git.status(path).then(isDirty, () => false);

  async function readApp(name: string, path: string): Promise<NavigationApp> {
    const state = await git.checkoutState(path).catch(() => null);
    const branch = state?.branch ?? (await git.currentBranch(path).catch(() => null));
    const detached = branch === "HEAD";
    return {
      name,
      path,
      branch: detached ? null : branch,
      detached,
      dirty: state ? isDirty(state.tree) : await readDirty(path),
    };
  }

  return {
    stage: "hub",
    scope: hubPath,

    async listTargets() {
      const apps = (await orderedApps(hubPath, fs)).filter((app) => !deps.apps || deps.apps.includes(app));
      const workspaceNames = await listWorktreeDirs(hubPath, fs);

      const readWorkspace = async (name: string): Promise<NavigationTarget> => {
        const path = getWorkspacePath(hubPath, name);
        const present: string[] = [];
        for (const app of apps) if (await fs.pathExists(resolve(path, app))) present.push(app);
        return {
          name,
          path,
          kind: name === "main" ? "default" : "workspace",
          apps: await Promise.all(
            present.map((app) => inWork({ workspace: name, app }, () => readApp(app, resolve(path, app))))
          ),
        };
      };
      const [workspaces, listed] = await Promise.all([
        Promise.all(workspaceNames.map(readWorkspace)),
        Promise.all(
          apps.map(async (app) => ({
            app,
            worktrees: await inWork({ app }, () => listWorktrees(resolve(getBarePath(hubPath), app))),
          }))
        ),
      ]);

      const hubSpellings = [hubPath, await real(hubPath).catch(() => hubPath)];
      const taken = new Set(workspaces.map((w) => w.name));
      const unmanaged: NavigationTarget[] = [];

      for (const { app, worktrees } of listed) {
        for (const wt of worktrees) {
          if (wt.bare || wt.prunable) continue;
          if (isManagedWorktreePath(hubSpellings, app, wt.path, workspaceNames)) continue;
          let name = unmanagedTargetName(app, wt);
          for (let n = 2; taken.has(name); n++) name = `${unmanagedTargetName(app, wt)}~${n}`;
          taken.add(name);
          unmanaged.push({
            name,
            path: wt.path,
            kind: "unmanaged",
            apps: [
              {
                name: app,
                path: wt.path,
                branch: wt.branch ?? null,
                detached: wt.detached,
                ...(wt.head ? { head: wt.head.slice(0, 7) } : {}),
                dirty: await inWork({ app }, () => readDirty(wt.path)),
              },
            ],
          });
        }
      }

      return [...workspaces, ...unmanaged].filter((target) => !deps.apps || target.apps.length > 0);
    },
  };
}

/**
 * The provider for wherever the command was run, or null when jade can't tell.
 * This is the one place that decides which stage of the journey applies: a
 * hub (named by `--hub`, or found above the current directory) gets the hub
 * provider; otherwise the context is resolved, and a clone, its workspaces or
 * a folder of clones get the pre-hub provider. `--hub` skips that discovery.
 */
export async function resolveNavigation(
  args: { hub?: unknown; workspace?: unknown },
  deps: HubNavigationDeps & { cwd?: string } = {}
): Promise<NavigationProvider | null> {
  const discovery = deps.discovery ?? realGitDiscoveryBackend;
  const location = await resolveLocation(args, { fs: deps.fs ?? realFileSystemBackend, git: discovery, cwd: deps.cwd });
  if (location.stage === "hub") return createHubNavigation(location.hub, deps);
  if (location.stage === "none") return null;
  return createStandaloneNavigation(location, discovery, deps.apps);
}
