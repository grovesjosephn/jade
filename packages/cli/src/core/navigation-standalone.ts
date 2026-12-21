import { basename } from "path";
import type { GitDiscoveryBackend, ListedWorktree } from "../adapters/git-discovery.ts";
import { type Home, type PreHubContext, homesScope } from "./context.ts";
import { type NavigationApp, type NavigationProvider, type NavigationTarget, unmanagedTargetName } from "./navigation.ts";

/**
 * Navigation before the hub, built from a resolved context:
 *
 * - The default target (`^`) is the home clone. With several homes in view
 *   (a folder of clones, or workspaces spanning repos) it is one target whose
 *   apps are the homes, sitting at the folder that holds them, so `^` goes to
 *   that folder and `^/<repo>` to one clone. Inside a clone it sits at the
 *   clone the command ran from.
 * - Each of jade's workspaces is a `workspace` target with the apps its marker
 *   lists (those whose worktree exists).
 * - Worktrees made by hand are `unmanaged` targets, named `<repo>@<branch>`.
 *
 * The scope is the directory holding the homes (homesScope), the same from a
 * clone, from its workspaces and from the folder, so `switch -` keeps working
 * wherever in that set of repos it runs.
 */
export function createStandaloneNavigation(context: PreHubContext, git: GitDiscoveryBackend, apps?: readonly string[]): NavigationProvider {
  const selected = (name: string) => !apps || apps.includes(name);
  const scope = homesScope(context.homes);

  return {
    stage: context.stage,
    scope,

    async listTargets() {
      // One `git worktree list` per home gives the branch and HEAD of every checkout.
      const listed = new Map<string, ListedWorktree>();
      for (const home of context.homes) {
        if (!selected(home.name)) continue;
        for (const wt of await git.listWorktrees(home.path)) listed.set(wt.path, wt);
      }

      const readApp = async (name: string, path: string): Promise<NavigationApp> => {
        const wt = listed.get(path);
        const branch = wt?.branch ?? null;
        const detached = wt !== undefined && wt.branch === null;
        return {
          name,
          path,
          branch,
          detached,
          ...(detached && wt?.head ? { head: wt.head.slice(0, 7) } : {}),
          dirty: await git.isDirty(path),
        };
      };

      const taken = new Set<string>();
      const unique = (base: string) => {
        let name = base;
        for (let n = 2; taken.has(name); n++) name = `${base}~${n}`;
        taken.add(name);
        return name;
      };

      // Workspace names come from their markers; claim them first so the default
      // and unmanaged targets give way on a clash.
      for (const w of context.workspaces) taken.add(w.name);

      const workspaces: NavigationTarget[] = await Promise.all(
        context.workspaces.map(async (w) => ({
          name: w.name,
          path: w.path,
          kind: "workspace" as const,
          apps: await Promise.all(w.apps.filter((a) => a.home !== null && selected(a.name)).map((a) => readApp(a.name, a.path))),
        }))
      );

      const homes = context.homes;
      const defaultTarget: NavigationTarget | null =
        homes.length === 0
          ? null
          : {
              name: unique(homes.length === 1 ? homes[0]!.name : basename(scope) || "^"),
              path: defaultPath(context, scope),
              kind: "default",
              apps: await Promise.all(homes.filter((h) => selected(h.name)).map((h) => readApp(h.name, h.path))),
            };

      const homeName = (path: string) => homes.find((h: Home) => h.path === path)?.name ?? basename(path);
      const unmanaged: NavigationTarget[] = await Promise.all(
        context.unmanaged.filter((wt) => selected(homeName(wt.home))).map(async (wt) => {
          const app = homeName(wt.home);
          return {
            name: unique(unmanagedTargetName(app, { branch: wt.branch ?? undefined, head: wt.head })),
            path: wt.path,
            kind: "unmanaged" as const,
            apps: [await readApp(app, wt.path)],
          };
        })
      );

      return [...(defaultTarget ? [defaultTarget] : []), ...workspaces, ...unmanaged].filter((target) => !apps || target.apps.length > 0);
    },
  };
}

/** Where `^` lands: the clone the command ran from, else the one home, else the folder holding them */
function defaultPath(context: PreHubContext, scope: string): string {
  if (context.currentHome) return context.currentHome;
  return scope;
}
