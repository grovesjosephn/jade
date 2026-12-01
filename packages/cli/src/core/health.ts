import { resolve } from "path";
import type { ResolvedWorkspace } from "./workspace.ts";
import { getAppEnvSourcePath } from "./env.ts";
import type { GitBackend, WorktreeStatus } from "../adapters/git-backend.ts";
import type { BaseComparison } from "../adapters/git.ts";
import { redactUrls } from "./redact.ts";
import type { FileSystemBackend } from "../adapters/fs-backend.ts";
import { getAppDefaultBranch, type JadeConfig } from "./config.ts";
import { getBarePath } from "./layout.ts";
import { expectedBranch, type WorkspaceMeta } from "./workspace-meta.ts";

/**
 * Per-app health checks for one workspace, shared by `jade status`
 * (which reports them) and `jade doctor` (which acts on them).
 */

type AttentionKind =
  | "branch-drift"
  | "detached-head"
  | "missing-worktree"
  | "missing-env"
  | "git-error"
  | "unpublished"
  | "behind-default"
  | "origin-mismatch";

export interface Attention {
  app: string;
  kind: AttentionKind;
  message: string;
  fix?: string;
}

export interface AppReport {
  name: string;
  present: boolean;
  path: string;
  branch: string | null;
  /** The branch this workspace expects the app on; null when the app isn't expected here */
  expectedBranch: string | null;
  /** On a branch other than the expected one. Only checked in `main`; other workspaces' branches are free to change. */
  drift: boolean;
  detached: boolean;
  tree: (WorktreeStatus & { clean: boolean }) | null;
  env: { present: boolean; sourceAvailable: boolean } | null;
  /** Whether the app has an origin remote; null when not checked (terse view, or not present) */
  published: boolean | null;
  /** The URL `origin` points at, credentials masked; null when not checked or there's no origin */
  originUrl: string | null;
  /** The app's default branch, what `base` is measured against; null when not present */
  defaultBranch: string | null;
  /**
   * HEAD against the default branch as of the last fetch (jade never fetches
   * here); null when there's nothing to compare against or it couldn't be read.
   */
  base: BaseComparison | null;
  error: string | null;
}

/**
 * The app's default branch: jade.json when it names one, else what the bare
 * repo's HEAD says, else "main".
 */
async function resolveDefaultBranch(
  hub: string,
  appName: string,
  git: GitBackend,
  config: JadeConfig
): Promise<string> {
  const configured = getAppDefaultBranch(config, appName);
  if (configured) return configured;
  try {
    return await git.getDefaultBranch(resolve(getBarePath(hub), appName));
  } catch {
    return "main";
  }
}

/**
 * The branch an app should be on in a workspace. `main` tracks each app's default
 * branch (which isn't necessarily called "main"); other workspaces follow their
 * metadata, else the workspace name.
 */
async function resolveExpectedBranch(
  hub: string,
  workspace: ResolvedWorkspace,
  appName: string,
  git: GitBackend,
  config: JadeConfig,
  meta: WorkspaceMeta | null
): Promise<string | null> {
  if (workspace.isMain) return resolveDefaultBranch(hub, appName, git, config);
  return expectedBranch(workspace.name, appName, meta);
}

/**
 * Gather per-app state for one workspace. Runs the apps concurrently: this is
 * the only view that makes git calls, so per-app latency is what the user feels.
 *
 * `detailed` gates the work the terse text view never renders — a status call,
 * two stats and the origin URL per app. The terse view still reads the branch
 * and compares it with the default branch (that's what its `[behind]` marker
 * shows), so it costs a handful of local git calls per app and no network.
 */
export async function collectApps(
  hub: string,
  workspace: ResolvedWorkspace,
  git: GitBackend,
  fs: FileSystemBackend,
  config: JadeConfig,
  meta: WorkspaceMeta | null,
  detailed: boolean
): Promise<AppReport[]> {
  return await Promise.all(
    workspace.apps.map(async (app): Promise<AppReport> => {
      const expected = await resolveExpectedBranch(hub, workspace, app.name, git, config, meta);

      if (!app.present) {
        return {
          name: app.name,
          present: false,
          path: app.path,
          branch: null,
          expectedBranch: expected,
          drift: false,
          detached: false,
          tree: null,
          env: null,
          published: null,
          originUrl: null,
          defaultBranch: null,
          base: null,
          error: null,
        };
      }

      const env = detailed
        ? {
            present: await fs.pathExists(resolve(app.path, ".env")),
            sourceAvailable: await fs.pathExists(getAppEnvSourcePath(hub, app.name)),
          }
        : null;
      // A config read, not a network call; still gated, to keep the terse view at one git call per app.
      const published = detailed
        ? await git.hasOrigin(resolve(getBarePath(hub), app.name)).catch(() => null)
        : null;

      const rawOrigin = detailed
        ? await git.originUrl(resolve(getBarePath(hub), app.name)).catch(() => null)
        : null;
      const originUrl = rawOrigin === null ? null : redactUrls(rawOrigin);

      // The base comparison is advisory: failing to read it must not mark the
      // whole app as broken, so it gets its own guard apart from the catch below.
      const defaultBranch =
        workspace.isMain && expected ? expected : await resolveDefaultBranch(hub, app.name, git, config);
      const base = await git.compareToBase(app.path, defaultBranch).catch(() => null);

      try {
        const [branch, tree] = await Promise.all([
          git.currentBranch(app.path),
          detailed ? git.status(app.path) : null,
        ]);

        // `rev-parse --abbrev-ref HEAD` reports the literal "HEAD" when detached;
        // that isn't branch drift, it's a different problem worth naming.
        const detached = branch === "HEAD";
        // Only `main` is pinned to a branch (each app's default). Any other
        // workspace starts its apps on the expected branch, but they're free to
        // switch or rename branches afterwards, so a different name isn't drift.
        const drift = workspace.isMain && !detached && expected !== null && branch !== expected;

        return {
          name: app.name,
          present: true,
          path: app.path,
          branch,
          expectedBranch: expected,
          drift,
          detached,
          tree: tree
            ? { ...tree, clean: tree.staged === 0 && tree.unstaged === 0 && tree.untracked === 0 }
            : null,
          env,
          published,
          originUrl,
          defaultBranch,
          base,
          error: null,
        };
      } catch (error) {
        // One broken worktree must not sink the whole report.
        return {
          name: app.name,
          present: true,
          path: app.path,
          branch: null,
          expectedBranch: expected,
          drift: false,
          detached: false,
          tree: null,
          env,
          published,
          originUrl,
          defaultBranch,
          base,
          error: String(error),
        };
      }
    })
  );
}

export function buildAttention(workspace: ResolvedWorkspace, apps: AppReport[]): Attention[] {
  const attention: Attention[] = [];

  for (const app of apps) {
    if (!app.present) {
      // A workspace with metadata (e.g. a review) leaves some apps out on purpose.
      if (app.expectedBranch !== null) {
        attention.push({
          app: app.name,
          kind: "missing-worktree",
          message: "no worktree in this workspace",
          fix: `jade workspace add ${workspace.name} --apps ${app.name}`,
        });
      }
      continue;
    }

    if (app.error) {
      attention.push({
        app: app.name,
        kind: "git-error",
        message: `could not read git state: ${app.error}`,
      });
      continue;
    }

    const target = app.expectedBranch ?? workspace.name;

    if (app.detached) {
      attention.push({
        app: app.name,
        kind: "detached-head",
        message: "detached HEAD, not on a branch",
        // `jade checkout --app` resolves the app relative to cwd.
        fix: `cd ${workspace.path} && jade checkout ${target} --app ${app.name}`,
      });
    } else if (app.drift) {
      attention.push({
        app: app.name,
        kind: "branch-drift",
        message: `on '${app.branch}', not the default branch '${target}'`,
        fix: `cd ${workspace.path} && jade checkout ${target} --app ${app.name}`,
      });
    }

    if (app.published === false) {
      attention.push({
        app: app.name,
        kind: "unpublished",
        message: "no remote yet; .bare/ holds the only copy",
        fix: `jade publish ${app.name}`,
      });
    }

    // What origin is, as far as jade can tell from the refs it already has: a
    // remote that lacks the default branch, or whose history doesn't meet this
    // worktree's at all, is probably not this app's repository.
    if (app.base && !app.base.related) {
      attention.push({
        app: app.name,
        kind: "origin-mismatch",
        message: `shares no history with ${app.base.ref}; origin may point at a different repository (check \`git remote -v\` in .bare/${app.name})`,
      });
    } else if (app.published && app.base === null && app.defaultBranch) {
      attention.push({
        app: app.name,
        kind: "origin-mismatch",
        message: `origin has no '${app.defaultBranch}' branch as of the last fetch; origin may point at a different repository (check \`git remote -v\` in .bare/${app.name})`,
      });
    } else if (app.base && app.base.behind > 0) {
      attention.push({
        app: app.name,
        kind: "behind-default",
        message:
          `${app.base.behind} commit${app.base.behind === 1 ? "" : "s"} behind ${app.base.ref}` +
          (app.base.ahead > 0 ? `, ${app.base.ahead} ahead` : "") +
          " (as of the last fetch)",
        fix: workspace.isMain
          ? "jade update"
          : `jade update, then: git -C ${app.path} merge ${app.base.ref}`,
      });
    }

    if (app.env && !app.env.present && app.env.sourceAvailable) {
      attention.push({
        app: app.name,
        kind: "missing-env",
        message: ".env missing, source available",
        fix: "jade env sync",
      });
    }
  }

  return attention;
}
