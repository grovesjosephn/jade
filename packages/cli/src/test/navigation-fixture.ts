import { mkdir } from "fs/promises";
import { createHubFixture, type HubFixture } from "./hub-fixture.ts";
import type { RawWorktree, WorktreeLister } from "../adapters/git/worktree-lister.ts";

export interface NavigationFixture extends HubFixture {
  /** Worktrees git reports per bare repo, on top of the ones in the layout */
  extraWorktrees: Map<string, RawWorktree[]>;
  lister: WorktreeLister;
}

/**
 * A hub with `apps` on main and a workspace `feat` holding all of them on
 * branch `feat`, with a fake `git worktree list` that reports exactly those
 * (the way git would) plus whatever a test adds to `extraWorktrees[app]`.
 */
export async function createNavigationFixture(apps: string[] = ["api", "web"]): Promise<NavigationFixture> {
  const fx = await createHubFixture(apps);

  for (const app of apps) {
    const path = fx.appPath("feat", app);
    await mkdir(path, { recursive: true });
    fx.mock.getState(fx.barePath(app))!.worktrees.set(path, "feat");
  }

  const extraWorktrees = new Map<string, RawWorktree[]>();
  const lister: WorktreeLister = async (barePath) => {
    const app = apps.find((a) => fx.barePath(a) === barePath)!;
    const inLayout: RawWorktree[] = [fx.appPath("main", app), fx.appPath("feat", app)].map((path, i) => ({
      path,
      head: "a".repeat(40),
      branch: i === 0 ? "main" : "feat",
      detached: false,
      bare: false,
      locked: false,
      prunable: false,
    }));
    const bare: RawWorktree = { path: barePath, detached: false, bare: true, locked: false, prunable: false };
    return [bare, ...inLayout, ...(extraWorktrees.get(app) ?? [])];
  };

  return { ...fx, extraWorktrees, lister };
}

export const unmanagedWorktree = (path: string, over: Partial<RawWorktree> = {}): RawWorktree => ({
  path,
  head: "b".repeat(40),
  detached: false,
  bare: false,
  locked: false,
  prunable: false,
  ...over,
});
