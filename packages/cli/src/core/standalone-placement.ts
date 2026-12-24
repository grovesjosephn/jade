import { basename, dirname, resolve } from "path";
import { type FileSystemBackend, realFileSystemBackend } from "../adapters/fs-backend.ts";
import { isUsableName } from "./names.ts";
import { readStandaloneMeta } from "./workspace-meta.ts";

/** Where a new pre-hub workspace goes, or why it can't be made */
export type StandalonePlacement =
  | {
      ok: true;
      /** `<homes' parent>/<name>` */
      path: string;
      /** One worktree per home, at `<path>/<repo>`, named after the home's directory */
      apps: { name: string; home: string; path: string }[];
    }
  | { ok: false; reason: string };

/**
 * Place a pre-hub workspace: it always goes beside the home clones it uses,
 * at `<homes' parent>/<name>/<repo>/`, even for one repo, so adding a second
 * repo later moves nothing. A folder of clones counts as those clones' parent.
 * Pure: whether something already sits there is standaloneTargetState's job.
 */
export function placeStandaloneWorkspace(name: string, homes: string[]): StandalonePlacement {
  if (!isUsableName(name)) {
    return { ok: false, reason: `"${name}" can't be a workspace name: use letters, digits, ".", "_" and "-", starting with a letter or digit` };
  }
  const unique = [...new Set(homes.map((h) => resolve(h)))];
  if (unique.length === 0) return { ok: false, reason: "a workspace needs at least one repo" };

  const parents = [...new Set(unique.map((h) => dirname(h)))];
  if (parents.length > 1) {
    return {
      ok: false,
      reason: `the repos live in different directories (${parents.join(", ")}); a workspace goes beside the clones it uses, so they must share one`,
    };
  }
  const clash = unique.find((h) => basename(h) === name);
  if (clash) return { ok: false, reason: `"${name}" is the name of the clone at ${clash}; pick another name` };

  const path = resolve(parents[0]!, name);
  return {
    ok: true,
    path,
    apps: unique.map((home) => ({ name: basename(home), home, path: resolve(path, basename(home)) })),
  };
}

/**
 * What already sits where a pre-hub workspace would go:
 *
 * - "free": nothing; the workspace can be made.
 * - "workspace": a jade workspace (it carries a standalone marker), which can be added to.
 * - "taken": anything else, which jade must refuse to use.
 */
export async function standaloneTargetState(
  path: string,
  fs: FileSystemBackend = realFileSystemBackend
): Promise<"free" | "workspace" | "taken"> {
  if (!(await fs.pathExists(path))) return "free";
  return (await readStandaloneMeta(path, fs)) ? "workspace" : "taken";
}
