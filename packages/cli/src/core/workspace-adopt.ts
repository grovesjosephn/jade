import { basename } from "path";
import type { FileSystemBackend } from "../adapters/fs-backend.ts";
import type { ResolvedWorkspace } from "./workspace.ts";
import { getWorkspaceMetaPath, readWorkspaceMeta, writeWorkspaceMeta, type WorkspaceMeta } from "./workspace-meta.ts";

/**
 * Adopting an older partial workspace: one made before subset metadata existed
 * has none, so it's expected to hold every app. Adopting records the apps it
 * holds as its subset. `jade doctor --adopt` and the MCP server's
 * `jade_doctor_adopt` both go through here.
 */
export type AdoptionPlan = { ok: true; meta: WorkspaceMeta; total: number } | { ok: false; reason: string };

/** What adopting would record, or why there's nothing to adopt. Only reads. */
export async function planAdoption(workspace: ResolvedWorkspace, fs: FileSystemBackend): Promise<AdoptionPlan> {
  const no = (reason: string): AdoptionPlan => ({ ok: false, reason });
  if (workspace.isMain) return no("main holds every app on its default branch, so it has no subset to record");
  if (!workspace.exists) return no(`'${workspace.name}' isn't a workspace`);
  const meta = await readWorkspaceMeta(workspace.path, fs);
  if (meta) return no(`'${workspace.name}' already records its apps (kind '${meta.kind}'); left as it is`);
  // Listed rather than checked for, so a dangling link counts as a file that's there.
  if ((await fs.listEntries(workspace.path)).includes(basename(getWorkspaceMetaPath(workspace.path)))) {
    return no(`'${workspace.name}' has a .jade-group.json jade can't use; left as it is, look at it by hand`);
  }
  const present = workspace.apps.filter((a) => a.present);
  if (present.length === 0) return no(`'${workspace.name}' holds no apps`);
  if (present.length === workspace.apps.length) return no(`'${workspace.name}' holds every app, so nothing is missing`);
  // The same expected branch `jade new` records for a new subset.
  const branches = Object.fromEntries(present.map((a) => [a.name, workspace.name]));
  return { ok: true, meta: { kind: "subset", branches }, total: workspace.apps.length };
}

/** Record a planned adoption. Fails rather than replace a file that appeared since the plan. */
export async function writeAdoption(
  workspace: ResolvedWorkspace,
  plan: Extract<AdoptionPlan, { ok: true }>,
  fs: FileSystemBackend
): Promise<void> {
  await writeWorkspaceMeta(workspace.path, plan.meta, fs, "wx");
}
