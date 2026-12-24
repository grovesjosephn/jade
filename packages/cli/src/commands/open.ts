import { defineCommand } from "citty";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { resolve } from "path";
import { intro, outro, log } from "../adapters/ui.ts";
import { getWorkspacePath } from "../core/layout.ts";
import { listBareRepos } from "../core/hub-scan.ts";
import { getAppNames } from "../core/config.ts";
import type { FileSystemBackend } from "../adapters/fs-backend.ts";
import type { ConfigBackend } from "../core/config-backend.ts";
import { foregroundSignals, runChild } from "../adapters/foreground.ts";
import { findTuiWorkspaceByLabel, type HerdrTuiRunner } from "../adapters/herdr-tui.ts";
import {
  defaultRunTmux,
  defaultAttachTmux,
  tmuxSessionExists,
  type TmuxRunner,
  type TmuxAttacher,
} from "../adapters/tmux.ts";
import {
  defaultRunRex,
  findRexSessionByLabel,
  parseCreatedRexSession,
  rexAppClientIds,
  type RexRunner,
} from "../adapters/rex.ts";
import { hubArgs } from "../core/hub.ts";
import { requireHub, requireWorkspace } from "../core/require-hub.ts";
import { CommandFailed } from "../runtime/errors.ts";
import { callResult, catchCall, mapCallError } from "../runtime/instrument.ts";
import { effectCommand, runCommand } from "../runtime/runtime.ts";
import { Config, Files, HerdrTui, core } from "../runtime/services.ts";
import { withWork } from "../runtime/run-context.ts";

export type { HerdrTuiRunner, TmuxRunner, TmuxAttacher, RexRunner };

type Multiplexer = "herdr-tui" | "tmux" | "rex";

/**
 * Which multiplexer `jade open` drives. `--tmux` always wins. Otherwise the
 * innermost multiplexer we're running in: herdr-tui (`HERDR_ENV=1`), then a
 * tmux client (`$TMUX`, which also covers tmux running inside a Rex pane),
 * then Rex (`REX_BLOCK`). tmux is the fallback from a plain terminal.
 */
function pickMultiplexer(forceTmux: boolean): Multiplexer {
  if (forceTmux) return "tmux";
  if (process.env.HERDR_ENV === "1") return "herdr-tui";
  if (process.env.TMUX) return "tmux";
  if (process.env.REX_BLOCK) return "rex";
  return "tmux";
}

/** Find an existing herdr-tui workspace's id by its label, from `workspace list` JSON. */
function findWorkspaceIdByLabel(listOutput: string, label: string): string | null {
  return findTuiWorkspaceByLabel(listOutput, label)?.workspaceId ?? null;
}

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
 * tmux backend for `jade open`. Mirrors the herdr-tui flow (focus an existing
 * session, else create one) but addresses everything by name — tmux has no
 * opaque ids to parse out of JSON like herdr-tui does. Has no precondition of its
 * own (unlike herdr-tui's `HERDR_ENV` requirement) — it works from anywhere,
 * handing off to the session differently depending on where "anywhere" is:
 *
 * - Already attached to a tmux client (`$TMUX` set): a quick, non-blocking
 *   `switch-client` — you're already looking at a tmux client, just point it
 *   at the new session.
 * - Inside a herdr-tui pane (`--tmux` forced the tmux backend despite
 *   `HERDR_ENV=1`): create/find the session and stop there. There's no plain
 *   terminal to hand off to, and attaching would nest a tmux client inside
 *   the herdr-tui pane, so it's left running in the background instead.
 * - Otherwise (a plain terminal, no multiplexer at all): hand the terminal
 *   over to an interactive `attach-session` via `attachTmux`.
 *
 * Returns the tmux client's exit code when it does that interactive attach,
 * or `undefined` for the other two (non-blocking) cases. The command exits with
 * that code, including 0, once the program has finished.
 */
const openWithTmux = Effect.fn("jade.open.tmux")(function* (
  runTmux: TmuxRunner,
  attachTmux: TmuxAttacher,
  workspace: string,
  workspacePath: string,
  apps: string[]
) {
  const attachedToTmux = Boolean(process.env.TMUX);
  const inHerdrTui = process.env.HERDR_ENV === "1";
  const tmux = (args: string[]) => core("tmux", () => runTmux(args));

  const existed = yield* core("tmux.hasSession", () => tmuxSessionExists(runTmux, workspace));

  if (!existed) {
    const created = yield* tmux(["new-session", "-d", "-s", workspace, "-n", workspace, "-c", workspacePath]);
    if (created.exitCode !== 0) {
      return yield* new CommandFailed({
        message: `Failed to create tmux session '${workspace}': ${created.stderr || created.stdout}`,
      });
    }

    for (const app of apps) {
      // Trailing colon forces a session-only target — the root window shares
      // its name with the session, so a bare `-t workspace` is ambiguous and tmux
      // resolves it to that window instead of "append to this session".
      yield* tmux(["new-window", "-t", `${workspace}:`, "-n", app, "-c", resolve(workspacePath, app)]).pipe(
        withWork({ app })
      );
    }

    // Creating windows leaves the last one selected; bring focus back to root.
    yield* tmux(["select-window", "-t", `${workspace}:${workspace}`]);

    if (apps.length > 0) {
      log.success(`Opened tmux session '${workspace}' with windows: ${workspace} (root), ${apps.join(", ")}`);
    } else {
      log.warn(`No apps found in '${workspace}'. Opened the '${workspace}' tmux session with a root window only.`);
    }
  }

  if (attachedToTmux) {
    yield* tmux(["switch-client", "-t", workspace]);
    outro(
      existed
        ? `Focused existing '${workspace}' tmux session. Run claude in its root window for cross-app context.`
        : `Ready — run claude in the '${workspace}' root window for cross-app context.`
    );
    return undefined;
  }

  if (inHerdrTui) {
    outro(
      existed
        ? `tmux session '${workspace}' is already running in the background. Attach from a terminal with 'tmux attach -t ${workspace}'.`
        : `tmux session '${workspace}' created in the background. Attach from a terminal with 'tmux attach -t ${workspace}'.`
    );
    return undefined;
  }

  outro(
    existed
      ? `Attaching to existing '${workspace}' tmux session. Run claude in its root window for cross-app context.`
      : `Ready — run claude in the '${workspace}' root window for cross-app context.`
  );
  // The client owns the terminal until the user detaches.
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const signals = yield* foregroundSignals({ secondInterrupt: "wait" });
      return yield* runChild((signal) => attachTmux(workspace, signal), signals.signal);
    })
  );
});

/**
 * Rex backend for `jade open`, used inside a Rex terminal (`REX_BLOCK` set).
 * The jade workspace becomes a Rex session labeled with its name: a root
 * window at the workspace folder plus one window per app. An existing session
 * with that label is reused as-is (on whichever window was active, like tmux's
 * switch-client). Either way, jade then asks the Rex app showing this terminal
 * to go to that session (a new one's root window), which needs Remote
 * Control turned on in Rex.app's settings; when it can't, the session is
 * still there in the sidebar and jade says so instead of failing.
 */
const openWithRex = Effect.fn("jade.open.rex")(function* (
  runRex: RexRunner,
  workspace: string,
  workspacePath: string,
  apps: string[]
) {
  const rex = (args: string[]) => core("rex", () => runRex(args));
  let sessionId = findRexSessionByLabel(yield* rex(["ls", "--json"]), workspace);
  let rootWindowId: string | null = null;
  const existed = sessionId !== null;

  if (!sessionId) {
    const created = parseCreatedRexSession(
      yield* rex(["new", workspace, "-c", workspacePath, "--window", workspace, "--json"])
    );
    if (!created) {
      return yield* new CommandFailed({ message: `Rex did not return a session id for '${workspace}'.` });
    }
    sessionId = created.sessionId;
    rootWindowId = created.rootWindowId;

    for (const app of apps) {
      yield* rex([
        "window",
        "new",
        "-s",
        sessionId,
        app,
        "-c",
        resolve(workspacePath, app),
        "--focus=false",
        "--json",
      ]).pipe(withWork({ app }));
    }

    if (apps.length > 0) {
      log.success(`Opened Rex session '${workspace}' with windows: ${workspace} (root), ${apps.join(", ")}`);
    } else {
      log.warn(`No apps found in '${workspace}'. Opened the '${workspace}' Rex session with a root window only.`);
    }
  }

  // Switch the Rex app(s) showing this terminal over to the session.
  const selectArgs = [`session_id=${sessionId}`, ...(rootWindowId ? [`window_id=${rootWindowId}`] : [])];
  let switched = false;
  let switchError: string | null = null;
  const reason = (error: unknown) => (error instanceof Error ? error.message : String(error));
  const clientArgs = ["client", "ls", "--json", ...(process.env.REX_BLOCK ? ["-s", process.env.REX_BLOCK] : [])];
  const clients = yield* callResult(rex(clientArgs));
  if (Result.isFailure(clients)) switchError = reason(clients.failure);
  else {
    for (const clientId of rexAppClientIds(clients.success)) {
      const selected = yield* callResult(rex(["-C", clientId, "do", "session.select", ...selectArgs]));
      if (Result.isSuccess(selected)) switched = true;
      else switchError = reason(selected.failure);
    }
  }

  if (!switched) {
    log.warn(
      switchError
        ? `Couldn't switch Rex to '${workspace}': ${switchError}`
        : `No Rex app is showing this terminal, so jade couldn't switch to '${workspace}'.`
    );
    outro(
      existed
        ? `Rex session '${workspace}' is already open. Pick it in Rex's session list.`
        : `Rex session '${workspace}' is ready. Pick it in Rex's session list, and run claude in its root window for cross-app context.`
    );
    return;
  }

  outro(
    existed
      ? `Switched to existing '${workspace}' Rex session. Run claude in its root window for cross-app context.`
      : `Ready — run claude in the '${workspace}' root window for cross-app context.`
  );
});

export interface OpenArgs {
  group?: string;
  tmux?: boolean;
  hub?: unknown;
  workspace?: unknown;
}

/**
 * `jade open` as an Effect. An interactive tmux attach ends the command with
 * tmux's own exit code (a silent `CommandFailed`, 0 included).
 */
const openEffect = Effect.fn("jade.open")(function* (
  args: OpenArgs,
  runTmux: TmuxRunner = defaultRunTmux,
  attachTmux: TmuxAttacher = defaultAttachTmux,
  runRex: RexRunner = defaultRunRex
) {
  const hub = yield* requireHub(args);
  const files = yield* Files;
  const config = yield* Config;

  const multiplexer = pickMultiplexer(Boolean(args.tmux));

  const workspace = yield* requireWorkspace(hub, args.group, "Name one: jade open <workspace>.");
  const workspacePath = getWorkspacePath(hub, workspace);

  // Which apps are physically present in this workspace.
  const bareRepos = yield* core("listBareRepos", (b) => listBareRepos(hub, b.fs));
  const present = new Set<string>();
  for (const app of bareRepos) {
    if (yield* files.pathExists(resolve(workspacePath, app))) present.add(app);
  }

  // Order tabs by jade.json (the order apps were added) for a stable, intuitive
  // layout; append any present-but-unlisted apps alphabetically as a fallback.
  const configOrder = getAppNames(yield* config.readConfig(hub));
  const apps = [
    ...configOrder.filter((app) => present.has(app)),
    ...[...present].filter((app) => !configOrder.includes(app)).sort(),
  ];

  intro(`Opening '${workspace}' in ${multiplexer === "rex" ? "Rex" : multiplexer}`);

  if (multiplexer === "rex") {
    return yield* openWithRex(runRex, workspace, workspacePath, apps).pipe(
      withWork({ workspace }),
      mapCallError(
        (error) => new CommandFailed({ message: `Failed to drive Rex: ${error instanceof Error ? error.message : error}` })
      )
    );
  }

  if (multiplexer === "tmux") {
    const driveFailed = (cause: unknown) =>
      Effect.fail(new CommandFailed({ message: `Failed to drive tmux: ${cause}` }));
    const exitCode = yield* openWithTmux(runTmux, attachTmux, workspace, workspacePath, apps).pipe(
      withWork({ workspace }),
      catchCall(driveFailed),
      // The attacher itself failing to start the client.
      Effect.catchDefect(driveFailed)
    );
    if (exitCode !== undefined) return yield* new CommandFailed({ message: "", silent: true, exitCode });
    return;
  }

  const herdr = yield* HerdrTui;
  const focused = yield* Effect.gen(function* () {
    // If a herdr-tui workspace for this jade workspace already exists, just focus it —
    // re-running jade open shouldn't pile up duplicate workspaces/tabs.
    const existingId = findWorkspaceIdByLabel(yield* herdr.run(["workspace", "list"]), workspace);
    if (existingId) {
      yield* herdr.run(["workspace", "focus", existingId]);
      outro(`Focused existing '${workspace}' workspace. Run claude in its root tab for cross-app context.`);
      return true;
    }

    // Create a dedicated, focused herdr-tui workspace for this jade workspace so the
    // sidebar shows which workspace you're in. `workspace create` also spawns
    // an initial tab at workspacePath — that's our root tab; rename it to the
    // workspace so it reads clearly.
    const { workspaceId, rootTabId } = parseCreatedTuiWorkspace(
      yield* herdr.run(["workspace", "create", "--cwd", workspacePath, "--label", workspace, "--focus"])
    );

    if (!workspaceId) {
      return yield* new CommandFailed({ message: `herdr-tui did not return a workspace id for '${workspace}'.` });
    }

    if (rootTabId) yield* herdr.run(["tab", "rename", rootTabId, workspace]);

    // One tab per app inside the new workspace, without stealing focus so
    // the root tab stays active.
    for (const app of apps) {
      yield* herdr.run([
        "tab",
        "create",
        "--workspace",
        workspaceId,
        "--cwd",
        resolve(workspacePath, app),
        "--label",
        app,
        "--no-focus",
      ]).pipe(withWork({ app }));
    }
    return false;
  }).pipe(
    withWork({ workspace }),
    mapCallError((error) => new CommandFailed({ message: `Failed to drive herdr-tui: ${error}` }))
  );
  if (focused) return;

  if (apps.length > 0) {
    log.success(`Opened workspace '${workspace}' with tabs: ${workspace} (root), ${apps.join(", ")}`);
  } else {
    log.warn(`No apps found in '${workspace}'. Opened the '${workspace}' workspace with a root tab only.`);
  }

  outro(`Ready — run claude in the '${workspace}' root tab for cross-app context.`);
});

export function makeOpenCommand(
  runHerdrTui?: HerdrTuiRunner,
  fs?: FileSystemBackend,
  config?: ConfigBackend,
  runTmux: TmuxRunner = defaultRunTmux,
  attachTmux: TmuxAttacher = defaultAttachTmux,
  runRex: RexRunner = defaultRunRex
) {
  return effectCommand(
    defineCommand({
      meta: {
        name: "open",
        description:
          "Open a workspace as a dedicated herdr-tui workspace, Rex session or tmux session (labeled with the workspace name), with a root tab/window plus one per app",
      },
      args: {
        group: {
          type: "positional",
          description: "Workspace to open (defaults to the current workspace, or 'main')",
          required: false,
        },
        ...hubArgs,
        tmux: {
          type: "boolean",
          description: "Force the tmux backend, even inside a herdr-tui pane (HERDR_ENV=1) or a Rex terminal (REX_BLOCK)",
          default: false,
        },
      },
      async run({ args }) {
        await runCommand(
          openEffect(
            { ...args, group: args.group as string | undefined, tmux: Boolean(args.tmux) },
            runTmux,
            attachTmux,
            runRex
          ),
          { name: "open", signals: "passthrough", backends: { herdrTui: runHerdrTui, fs, config } }
        );
      },
    })
  );
}

export default makeOpenCommand();
