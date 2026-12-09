import { resolve } from "path";
import { type FileSystemBackend, realFileSystemBackend } from "../adapters/fs-backend.ts";

/**
 * Optional metadata a workspace carries about what it is *supposed* to
 * look like, stored inside the workspace directory; `jade workspace remove`
 * deletes it along with the workspace (clearWorkspaceDirectory).
 *
 * Without it, every check assumes the default shape: each app on a branch named
 * after the workspace, every app present. A review workspace breaks both on purpose (its
 * apps sit on their real PR branches, and unmatched apps are left out), so it
 * records the expected branch per app instead.
 */
const WORKSPACE_KINDS = ["review", "import", "subset", "standalone"] as const;
type WorkspaceKind = (typeof WORKSPACE_KINDS)[number];

export interface WorkspaceMeta {
  /**
   * review: built by `jade review` from a ticket. import: made by `jade
   * import` for a branch whose name can't be a workspace name (e.g. `feature/x`).
   * subset: made by `jade new` with only some of the hub's apps
   * (`--apps`, or a partial pick at the prompt), or left with only some by
   * `jade workspace remove --apps`, so the rest are expected absent.
   * standalone: a workspace made before the hub, beside the home clones it
   * uses (`<parent>/<name>/<repo>/`). The marker is what makes it jade's: it
   * lists each app and its branch, and never the home's path, which jade reads
   * from git (`git rev-parse --git-common-dir`) so a moved clone can't leave a
   * stale path behind.
   *
   * Older jade reads a kind it doesn't know as no metadata (the default shape),
   * so adding a kind is safe; readWorkspaceMeta must keep doing that.
   */
  kind: WorkspaceKind;
  /** The workspace's name. Standalone workspaces record it; hub workspaces are named by their directory. */
  name?: string;
  /** For review workspaces, the id the workspace was built from, e.g. JADE-01 */
  ticket?: string;
  /** app name -> the branch it should be on; apps not listed are expected absent */
  branches: Record<string, string>;
}

/**
 * The marker file. Whether pre-hub workspaces keep this old name (with kind
 * "standalone") or get a new one is still open, so it is named here only:
 * everything else goes through getWorkspaceMetaPath and the helpers below.
 */
const WORKSPACE_META_FILE = ".jade-group.json";

function getWorkspaceMetaPath(workspacePath: string): string {
  return resolve(workspacePath, WORKSPACE_META_FILE);
}

/**
 * Read a workspace's metadata. Missing or unreadable metadata means "default
 * shape" — a corrupt file must not break status or doctor.
 */
export async function readWorkspaceMeta(
  workspacePath: string,
  fs: FileSystemBackend = realFileSystemBackend
): Promise<WorkspaceMeta | null> {
  // Unreadable includes a path that isn't a directory, or one jade may not read.
  const raw = await fs.readFile(getWorkspaceMetaPath(workspacePath)).catch(() => null);
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw);
    if (WORKSPACE_KINDS.includes(parsed?.kind) && typeof parsed.branches === "object" && parsed.branches) {
      return parsed as WorkspaceMeta;
    }
  } catch {
    // fall through
  }
  return null;
}

/**
 * Whether the directory carries a marker file at all, readable or not. The
 * scan for clones skips any such directory: it belongs to jade.
 */
export async function hasWorkspaceMarker(
  dirPath: string,
  fs: FileSystemBackend = realFileSystemBackend
): Promise<boolean> {
  return fs.pathExists(getWorkspaceMetaPath(dirPath));
}

/**
 * The directory's standalone (pre-hub) marker, or null when it has none, it
 * can't be read, or it's of another kind. This is what makes a directory one
 * of jade's pre-hub workspaces: jade only manages and reuses directories that
 * pass this.
 */
export async function readStandaloneMeta(
  dirPath: string,
  fs: FileSystemBackend = realFileSystemBackend
): Promise<WorkspaceMeta | null> {
  const meta = await readWorkspaceMeta(dirPath, fs);
  return meta?.kind === "standalone" ? meta : null;
}

export async function writeWorkspaceMeta(
  workspacePath: string,
  meta: WorkspaceMeta,
  fs: FileSystemBackend = realFileSystemBackend
): Promise<void> {
  await fs.writeFile(getWorkspaceMetaPath(workspacePath), JSON.stringify(meta, null, 2) + "\n");
}

/** Subset metadata listing `apps`, each on the workspace's own branch. */
export function subsetMeta(workspaceName: string, apps: string[]): WorkspaceMeta {
  return { kind: "subset", branches: Object.fromEntries(apps.map((app) => [app, workspaceName])) };
}

/**
 * The metadata once `removed` apps leave the workspace. Metadata that exists
 * drops their entries and keeps its kind. A workspace without metadata expects
 * every hub app, so it becomes a subset of the apps that `remain`.
 */
export function withoutApps(
  meta: WorkspaceMeta | null,
  workspaceName: string,
  removed: string[],
  remain: string[]
): WorkspaceMeta {
  if (!meta) return subsetMeta(workspaceName, remain);
  const branches = Object.fromEntries(Object.entries(meta.branches).filter(([app]) => !removed.includes(app)));
  return { ...meta, branches };
}

/**
 * Files that never keep a workspace directory alive: Finder drops `.DS_Store`
 * into any folder it shows, so it goes along with jade's own marker.
 */
const JUNK_FILES = [".DS_Store"];

/**
 * Tidy a workspace directory once its worktrees are gone: delete jade's
 * marker and junk files (JUNK_FILES), then the directory itself if nothing
 * else is in it. Anything else left behind is the user's, so the directory is
 * kept and its remaining entries are returned ([] when it was removed).
 */
export async function clearWorkspaceDirectory(
  workspacePath: string,
  fs: FileSystemBackend = realFileSystemBackend
): Promise<string[]> {
  await fs.remove(getWorkspaceMetaPath(workspacePath));
  for (const junk of JUNK_FILES) await fs.remove(resolve(workspacePath, junk));
  const leftover = await fs.listEntries(workspacePath);
  if (leftover.length === 0) await fs.removeEmptyDir(workspacePath);
  return leftover;
}

/**
 * The branch an app is expected to be on in this workspace, or null when the workspace
 * doesn't expect the app at all.
 */
export function expectedBranch(workspaceName: string, appName: string, meta: WorkspaceMeta | null): string | null {
  if (!meta) return workspaceName;
  return meta.branches[appName] ?? null;
}

/**
 * Record that `appName` belongs on `branch` in this workspace, where status and
 * doctor will look for it:
 *
 * - "recorded": the workspace has metadata, and now lists the app on `branch`.
 * - "default": no metadata, and `branch` is the workspace's name, which is what a
 *   workspace without metadata expects anyway. Nothing written.
 * - "mismatch": no metadata, and `branch` differs from the workspace's name.
 *   Nothing written; doctor will treat the workspace name as the app's branch
 *   (when re-adding or re-attaching it) unless the caller writes metadata.
 */
export async function recordAppBranch(
  workspacePath: string,
  workspaceName: string,
  appName: string,
  branch: string,
  fs: FileSystemBackend = realFileSystemBackend
): Promise<"recorded" | "default" | "mismatch"> {
  const meta = await readWorkspaceMeta(workspacePath, fs);
  if (meta) {
    meta.branches[appName] = branch;
    await writeWorkspaceMeta(workspacePath, meta, fs);
    return "recorded";
  }
  return branch === workspaceName ? "default" : "mismatch";
}
