import { resolve } from "path";
import { findTuiWorkspaceByLabel, type HerdrTuiRunner } from "../../adapters/herdr-tui.ts";
import { inWork } from "../../runtime/run-context.ts";
import type { OpenBackend } from "./backend.ts";

/** Pull the new workspace id and its initial tab id out of `workspace create` JSON. */
function parseCreatedTuiWorkspace(createOutput: string): { workspaceId: string | null; rootTabId: string | null } {
  try {
    const parsed = JSON.parse(createOutput);
    const result = parsed?.result ?? {};
    return {
      workspaceId: result.workspace?.workspace_id ?? result.workspace_id ?? null,
      rootTabId: result.tab?.tab_id ?? result.root_pane?.tab_id ?? null,
    };
  } catch {
    return { workspaceId: null, rootTabId: null };
  }
}

/**
 * A herdr-tui workspace per jade workspace, with a tab per app, used inside a
 * herdr-tui pane (`HERDR_ENV=1`). The sidebar then shows which workspace
 * you're in.
 */
export function herdrTuiBackend(runHerdrTui: HerdrTuiRunner): OpenBackend {
  return {
    name: "herdr-tui",
    session: "workspace",
    tab: "tab",
    errorText: String,

    async open({ workspace, path, apps }) {
      const existing = findTuiWorkspaceByLabel(await runHerdrTui(["workspace", "list"]), workspace);
      if (existing?.workspaceId) return { ok: true, existed: true, id: existing.workspaceId };

      // `workspace create` also makes a tab at `path`. That's the root tab;
      // rename it to the workspace so it reads clearly.
      const { workspaceId, rootTabId } = parseCreatedTuiWorkspace(
        await runHerdrTui(["workspace", "create", "--cwd", path, "--label", workspace, "--focus"])
      );
      if (!workspaceId) return { ok: false, reason: `herdr-tui did not return a workspace id for '${workspace}'.` };
      if (rootTabId) await runHerdrTui(["tab", "rename", rootTabId, workspace]);

      // Without stealing focus, so the root tab stays active.
      for (const app of apps) {
        const cwd = resolve(path, app);
        await inWork({ app }, () =>
          runHerdrTui(["tab", "create", "--workspace", workspaceId, "--cwd", cwd, "--label", app, "--no-focus"])
        );
      }
      return { ok: true, existed: false, id: workspaceId };
    },

    async show(_target, session) {
      // A new workspace was created focused.
      if (session.existed) await runHerdrTui(["workspace", "focus", session.id]);
      return { inView: true, verb: "Focused" };
    },
  };
}
