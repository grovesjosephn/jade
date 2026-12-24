import { resolve } from "path";
import {
  findRexSessionByLabel,
  parseCreatedRexSession,
  rexAppClientIds,
  type RexRunner,
} from "../../adapters/rex.ts";
import { inWork } from "../../runtime/run-context.ts";
import type { OpenBackend, Session } from "./backend.ts";

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * A Rex session per workspace, with a window per app, used inside a Rex
 * terminal (`REX_BLOCK` set). An existing session stays on whichever window was
 * active, like tmux's switch-client. `show` asks the Rex app showing this
 * terminal to go to the session, which needs Remote Control turned on in
 * Rex.app's settings; when it can't, the session is still there in the sidebar.
 */
export function rexBackend(runRex: RexRunner): OpenBackend {
  return {
    name: "Rex",
    session: "Rex session",
    tab: "window",
    errorText,

    async open({ workspace, path, apps }) {
      const existing = findRexSessionByLabel(await runRex(["ls", "--json"]), workspace);
      if (existing) return { ok: true, existed: true, id: existing };

      const created = parseCreatedRexSession(
        await runRex(["new", workspace, "-c", path, "--window", workspace, "--json"])
      );
      if (!created) return { ok: false, reason: `Rex did not return a session id for '${workspace}'.` };
      const id = created.sessionId;
      for (const app of apps) {
        await inWork({ app }, () =>
          runRex(["window", "new", "-s", id, app, "-c", resolve(path, app), "--focus=false", "--json"])
        );
      }
      return { ok: true, existed: false, id, rootTabId: created.rootWindowId };
    },

    async show({ workspace }, session) {
      const { switched, error } = await selectInApps(runRex, session);
      if (switched) return { inView: true, verb: "Switched to" };
      return {
        inView: false,
        warning: error
          ? `Couldn't switch Rex to '${workspace}': ${error}`
          : `No Rex app is showing this terminal, so jade couldn't switch to '${workspace}'.`,
        hint: session.existed
          ? `Rex session '${workspace}' is already open. Pick it in Rex's session list.`
          : `Rex session '${workspace}' is ready. Pick it in Rex's session list, and run claude in its root window for cross-app context.`,
      };
    },
  };
}

/** Switch every Rex app showing this terminal to the session, at its root window when it's new. Never rejects. */
async function selectInApps(runRex: RexRunner, session: Session): Promise<{ switched: boolean; error: string | null }> {
  const select = [`session_id=${session.id}`, ...(session.rootTabId ? [`window_id=${session.rootTabId}`] : [])];
  const block = process.env.REX_BLOCK;
  let switched = false;
  let error: string | null = null;
  try {
    const clients = await runRex(["client", "ls", "--json", ...(block ? ["-s", block] : [])]);
    for (const clientId of rexAppClientIds(clients)) {
      try {
        await runRex(["-C", clientId, "do", "session.select", ...select]);
        switched = true;
      } catch (thrown) {
        error = errorText(thrown);
      }
    }
  } catch (thrown) {
    error = errorText(thrown);
  }
  return { switched, error };
}
