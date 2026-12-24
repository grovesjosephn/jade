import { resolve } from "path";
import { type FileSystemBackend, realFileSystemBackend } from "../adapters/fs-backend.ts";
import { type GitBackend, realGitBackend } from "../adapters/git-backend.ts";
import { copyEnvToWorktree } from "./env.ts";
import { hubArgs } from "./hub.ts";
import { getBarePath, getWorkspacePath } from "./layout.ts";
import { expectedBranch, readWorkspaceMeta, recordAppBranch, writeWorkspaceMeta } from "./workspace-meta.ts";
import { inWork } from "../runtime/run-context.ts";

/**
 * The flags of `jade workspace new` (and so of `jade new`). Defined here, beside
 * `hubArgs`, because the deprecated `jade workspace add <name>` takes the same
 * ones and a command can't import another command.
 */
export const workspaceNewArgs = {
  name: {
    type: "positional",
    description: "Workspace name (also used as branch name for apps)",
    required: true,
  },
  all: {
    type: "boolean",
    alias: "a",
    description: "Add all apps to the workspace without prompting (before the hub: every repo in view)",
    default: false,
  },
  apps: {
    type: "string",
    description: "Comma-separated app names to add (bypasses --all and the interactive prompt)",
  },
  from: {
    type: "string",
    description:
      "Start new branches from this branch, tag or commit (origin/<from> preferred) instead of the repo's default branch",
  },
  ...hubArgs,
} as const;

export type ResolvedAppsList = {
  /** Requested apps that exist among bareRepos and aren't already in the workspace */
  selected: string[];
  /** Requested names that don't match any configured app */
  invalid: string[];
  /** Requested apps that are valid but already present in the workspace */
  alreadyPresent: string[];
};

/** Parses a comma-separated `--apps` value against the known/candidate app lists. Pure and unit-testable. */
export function resolveAppsList(rawApps: string, bareRepos: string[], candidateApps: string[]): ResolvedAppsList {
  const requested = Array.from(new Set(rawApps.split(",").map((a) => a.trim()).filter(Boolean)));
  const invalid = requested.filter((a) => !bareRepos.includes(a));
  const valid = requested.filter((a) => bareRepos.includes(a));
  return {
    selected: valid.filter((a) => candidateApps.includes(a)),
    invalid,
    alreadyPresent: valid.filter((a) => !candidateApps.includes(a)),
  };
}

/**
 * Keep the workspace's metadata in step with the apps just added, so status
 * and doctor know which apps belong in it:
 *
 * - A workspace that already has metadata (subset, review, import) gets the new
 *   apps added to its list.
 * - A new workspace made with only some of the hub's apps gets subset metadata
 *   listing them; without it, every other app would be reported missing.
 * - Otherwise (every app, or apps added to a workspace without metadata) it keeps
 *   the default shape and nothing is written.
 *
 * Apps that were selected but couldn't be added are listed on the workspace's
 * branch, so they still show up as missing and `jade doctor --add-missing` retries them.
 */
export async function recordWorkspaceApps(
  workspacePath: string,
  name: string,
  existing: boolean,
  selectedApps: string[],
  skipped: string[],
  branches: Record<string, string>,
  bareRepos: string[],
  fs: FileSystemBackend
): Promise<void> {
  const listed = { ...Object.fromEntries(skipped.map((app) => [app, name])), ...branches };
  const meta = existing ? await readWorkspaceMeta(workspacePath, fs) : null;
  if (meta) {
    await writeWorkspaceMeta(workspacePath, { ...meta, branches: { ...meta.branches, ...listed } }, fs);
  } else if (!existing && selectedApps.length < bareRepos.length) {
    await writeWorkspaceMeta(workspacePath, { kind: "subset", branches: listed }, fs);
  }
}

export type AddedToWorkspace =
  | { status: "present" }
  | { status: "added"; branch: string; envCopied: boolean };

/**
 * Put one of the hub's apps into an existing workspace: a worktree on the branch
 * the workspace expects for it (the workspace's name unless its metadata says
 * otherwise), recorded in the workspace's metadata when it has any, with the app's
 * `.env` copied in. Throws when git can't make the worktree. The caller checks that
 * the app is registered and the workspace exists.
 */
export async function addAppToWorkspace(
  hub: string,
  workspace: string,
  app: string,
  git: GitBackend = realGitBackend,
  fs: FileSystemBackend = realFileSystemBackend
): Promise<AddedToWorkspace> {
  const workspacePath = getWorkspacePath(hub, workspace);
  const appPath = resolve(workspacePath, app);
  return inWork({ workspace, app }, async () => {
    if (await fs.pathExists(appPath)) return { status: "present" };

    const wanted = expectedBranch(workspace, app, await readWorkspaceMeta(workspacePath, fs)) ?? workspace;
    const branch = (await git.worktreeAdd(resolve(getBarePath(hub), app), appPath, wanted)) ?? wanted;
    await recordAppBranch(workspacePath, workspace, app, branch, fs);
    const envCopied = await copyEnvToWorktree(hub, app, appPath, fs);
    return { status: "added", branch, envCopied };
  });
}
