import { resolve } from "path";
import { tmuxSessionExists, type TmuxAttacher, type TmuxRunner } from "../../adapters/tmux.ts";
import { inWork } from "../../runtime/run-context.ts";
import type { OpenBackend } from "./backend.ts";

/**
 * A tmux session per workspace, with a window per app. Everything is addressed
 * by name: tmux has no opaque ids to parse out of JSON. It works from
 * anywhere; what `show` does depends on where that is:
 *
 * - Already attached to a tmux client (`$TMUX` set): point that client at the
 *   session.
 * - Inside a herdr-tui pane (`--tmux` despite `HERDR_ENV=1`): leave the session
 *   in the background. Attaching would nest a tmux client inside the pane.
 * - Otherwise, a plain terminal: hand it over to an interactive client.
 */
export function tmuxBackend(runTmux: TmuxRunner, attachTmux: TmuxAttacher): OpenBackend {
  return {
    name: "tmux",
    session: "tmux session",
    tab: "window",
    errorText: String,

    async open({ workspace, path, apps }) {
      if (await tmuxSessionExists(runTmux, workspace)) return { ok: true, existed: true, id: workspace };

      const created = await runTmux(["new-session", "-d", "-s", workspace, "-n", workspace, "-c", path]);
      if (created.exitCode !== 0) {
        return {
          ok: false,
          reason: `Failed to create tmux session '${workspace}': ${created.stderr || created.stdout}`,
        };
      }
      for (const app of apps) {
        // Trailing colon forces a session-only target — the root window shares
        // its name with the session, so a bare `-t workspace` is ambiguous and tmux
        // resolves it to that window instead of "append to this session".
        await inWork({ app }, () => runTmux(["new-window", "-t", `${workspace}:`, "-n", app, "-c", resolve(path, app)]));
      }
      // Creating windows leaves the last one selected; bring focus back to root.
      await runTmux(["select-window", "-t", `${workspace}:${workspace}`]);
      return { ok: true, existed: false, id: workspace };
    },

    async show({ workspace }, { existed }) {
      if (process.env.TMUX) {
        await runTmux(["switch-client", "-t", workspace]);
        return { inView: true, verb: "Focused" };
      }
      if (process.env.HERDR_ENV === "1") {
        const state = existed ? "is already running" : "created";
        return {
          inView: false,
          hint: `tmux session '${workspace}' ${state} in the background. Attach from a terminal with 'tmux attach -t ${workspace}'.`,
        };
      }
      return { inView: true, verb: "Attaching to", attach: (signal) => attachTmux(workspace, signal) };
    },
  };
}
