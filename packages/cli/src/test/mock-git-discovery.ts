import { resolve, sep } from "path";
import type { GitDiscoveryBackend, ListedWorktree, RepoLocation } from "../adapters/git-discovery.ts";

/** A repo in the fake world */
export interface FakeRepo {
  /** The main checkout's root, or the bare repo's path */
  path: string;
  bare?: boolean;
  defaultBranch?: string | null;
  /** A repo with no commits yet (fresh `git init`) */
  empty?: boolean;
  /** Branch the main checkout is on (default "main"); ignored for bare repos */
  branch?: string | null;
  /** Linked worktrees; `branch: null` is a detached HEAD */
  worktrees?: { path: string; branch?: string | null; prunable?: boolean }[];
}

export interface FakeSubmodule {
  root: string;
  superproject: string;
}

export interface MockGitDiscovery {
  git: GitDiscoveryBackend;
  /** Every call made, for asserting on what was (or wasn't) asked */
  calls: { method: keyof GitDiscoveryBackend; path: string }[];
}

const inside = (path: string, root: string) => path === root || path.startsWith(root + sep);

/**
 * GitDiscoveryBackend over an in-memory set of repos: no git, no disk. A path
 * belongs to the deepest repo checkout, linked worktree or submodule that
 * contains it. `symlinks` maps a link to its target for `canonical`; `dirty`
 * lists the work trees that have uncommitted changes.
 */
export function createMockGitDiscovery(
  repos: FakeRepo[],
  options: { submodules?: FakeSubmodule[]; symlinks?: Record<string, string>; dirty?: string[] } = {}
): MockGitDiscovery {
  const calls: MockGitDiscovery["calls"] = [];

  type Hit = { root: string; location: RepoLocation };
  const candidates: Hit[] = [];
  for (const repo of repos) {
    const root = resolve(repo.path);
    candidates.push({
      root,
      location: repo.bare ? { kind: "bare", path: root } : { kind: "clone", root, gitDir: resolve(root, ".git") },
    });
    for (const wt of repo.worktrees ?? []) {
      const wtRoot = resolve(wt.path);
      const commonDir = repo.bare ? root : resolve(root, ".git");
      candidates.push({
        root: wtRoot,
        location: {
          kind: "worktree",
          root: wtRoot,
          gitDir: resolve(commonDir, "worktrees", wtRoot.split(sep).pop()!),
          commonDir,
          home: root,
          homeIsBare: repo.bare ?? false,
        },
      });
    }
  }
  for (const sub of options.submodules ?? []) {
    const root = resolve(sub.root);
    candidates.push({
      root,
      location: { kind: "submodule", root, gitDir: resolve(sub.superproject, ".git", "modules"), superproject: sub.superproject },
    });
  }
  // Deepest first, so a worktree nested under a clone's directory wins.
  candidates.sort((a, b) => b.root.length - a.root.length);

  const git: GitDiscoveryBackend = {
    async classify(path) {
      calls.push({ method: "classify", path });
      const target = resolve(path);
      return candidates.find((c) => inside(target, c.root))?.location ?? { kind: "none" };
    },
    async listWorktrees(repoPath) {
      calls.push({ method: "listWorktrees", path: repoPath });
      const repo = repos.find((r) => resolve(r.path) === resolve(repoPath));
      if (!repo) return [];
      const list: ListedWorktree[] = [];
      if (!repo.bare) {
        list.push({ path: resolve(repo.path), head: "0".repeat(40), branch: repo.branch === undefined ? "main" : repo.branch, isMain: true, prunable: false });
      }
      for (const wt of repo.worktrees ?? []) {
        list.push({
          path: resolve(wt.path),
          head: "1".repeat(40),
          branch: wt.branch === undefined ? null : wt.branch,
          isMain: false,
          prunable: wt.prunable ?? false,
        });
      }
      return list;
    },
    async defaultBranch(repoRoot) {
      calls.push({ method: "defaultBranch", path: repoRoot });
      const repo = repos.find((r) => resolve(r.path) === resolve(repoRoot));
      return repo?.defaultBranch === undefined ? "main" : repo.defaultBranch;
    },
    async hasCommits(repoRoot) {
      calls.push({ method: "hasCommits", path: repoRoot });
      return !repos.find((r) => resolve(r.path) === resolve(repoRoot))?.empty;
    },
    async canonical(path) {
      calls.push({ method: "canonical", path });
      const target = resolve(path);
      for (const [link, real] of Object.entries(options.symlinks ?? {})) {
        if (inside(target, resolve(link))) return resolve(real) + target.slice(resolve(link).length);
      }
      return target;
    },
    async isDirty(path) {
      calls.push({ method: "isDirty", path });
      return (options.dirty ?? []).some((d) => resolve(d) === resolve(path));
    },
  };
  return { git, calls };
}
