import { defineCommand } from "citty";
import * as Effect from "effect/Effect";
import { resolve } from "path";
import { intro, outro, log } from "../adapters/ui.ts";
import { getWorkspacePath } from "../core/layout.ts";
import { listBareRepos } from "../core/hub-scan.ts";
import { getAppNames } from "../core/config.ts";
import type { FileSystemBackend } from "../adapters/fs-backend.ts";
import type { ConfigBackend } from "../core/config-backend.ts";
import { foregroundSignals, runChild } from "../adapters/foreground.ts";
import type { HerdrTuiRunner } from "../adapters/herdr-tui.ts";
import { defaultRunTmux, defaultAttachTmux, type TmuxRunner, type TmuxAttacher } from "../adapters/tmux.ts";
import { defaultRunRex, type RexRunner } from "../adapters/rex.ts";
import { hubArgs } from "../core/hub.ts";
import type { OpenBackend, OpenTarget } from "../core/open/backend.ts";
import { herdrTuiBackend } from "../core/open/herdr-tui.ts";
import { rexBackend } from "../core/open/rex.ts";
import { tmuxBackend } from "../core/open/tmux.ts";
import { requireHub, requireWorkspace } from "../core/require-hub.ts";
import { CommandFailed } from "../runtime/errors.ts";
import { catchCall } from "../runtime/instrument.ts";
import { effectCommand, runCommand } from "../runtime/runtime.ts";
import { Backends, Config, Files, core } from "../runtime/services.ts";
import { withWork } from "../runtime/run-context.ts";

export type { HerdrTuiRunner, TmuxRunner, TmuxAttacher, RexRunner };

/** The programs `jade open` can drive; tests pass fakes */
interface Runners {
  runHerdrTui: HerdrTuiRunner;
  runTmux: TmuxRunner;
  attachTmux: TmuxAttacher;
  runRex: RexRunner;
}

/**
 * What `jade open` drives. `--tmux` always wins. Otherwise the innermost
 * multiplexer we're running in: herdr-tui (`HERDR_ENV=1`), then a tmux client
 * (`$TMUX`, which also covers tmux running inside a Rex pane), then Rex
 * (`REX_BLOCK`). tmux is the fallback from a plain terminal.
 */
function pickBackend(forceTmux: boolean, run: Runners): OpenBackend {
  if (!forceTmux) {
    if (process.env.HERDR_ENV === "1") return herdrTuiBackend(run.runHerdrTui);
    if (process.env.REX_BLOCK && !process.env.TMUX) return rexBackend(run.runRex);
  }
  return tmuxBackend(run.runTmux, run.attachTmux);
}

export interface OpenArgs {
  group?: string;
  tmux?: boolean;
  hub?: unknown;
  workspace?: unknown;
}

/** The workspace and the apps physically present in it, in tab order */
const findTarget = Effect.fn("jade.open.target")(function* (hub: string, workspace: string) {
  const files = yield* Files;
  const config = yield* Config;
  const path = getWorkspacePath(hub, workspace);
  const present = new Set<string>();
  for (const app of yield* core("listBareRepos", (b) => listBareRepos(hub, b.fs))) {
    if (yield* files.pathExists(resolve(path, app))) present.add(app);
  }

  // Order tabs by jade.json (the order apps were added) for a stable, intuitive
  // layout; append any present-but-unlisted apps alphabetically as a fallback.
  const configOrder = getAppNames(yield* config.readConfig(hub));
  const apps = [
    ...configOrder.filter((app) => present.has(app)),
    ...[...present].filter((app) => !configOrder.includes(app)).sort(),
  ];
  return { workspace, path, apps } satisfies OpenTarget;
});

function reportCreated({ session, tab }: OpenBackend, { workspace, apps }: OpenTarget): void {
  if (apps.length > 0) {
    log.success(`Opened ${session} '${workspace}' with ${tab}s: ${workspace} (root), ${apps.join(", ")}`);
  } else {
    log.warn(`No apps found in '${workspace}'. Opened the '${workspace}' ${session} with a root ${tab} only.`);
  }
}

/** Give the terminal to a client until the user leaves it; returns its exit code */
const attached = (attach: (signal: AbortSignal) => Promise<number>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const signals = yield* foregroundSignals({ secondInterrupt: "wait" });
      return yield* runChild(attach, signals.signal);
    })
  );

/** Open the workspace and bring it into view; returns the exit code of a client that had the terminal */
const openIn = Effect.fnUntraced(function* (backend: OpenBackend, target: OpenTarget) {
  const { workspace } = target;
  const opened = yield* core("openSession", () => backend.open(target));
  if (!opened.ok) return yield* new CommandFailed({ message: opened.reason });
  if (!opened.existed) reportCreated(backend, target);

  const shown = yield* core("showSession", () => backend.show(target, opened));
  if (!shown.inView) {
    if (shown.warning) log.warn(shown.warning);
    outro(shown.hint);
    return undefined;
  }
  outro(
    opened.existed
      ? `${shown.verb} existing '${workspace}' ${backend.session}. Run claude in its root ${backend.tab} for cross-app context.`
      : `Ready — run claude in the '${workspace}' root ${backend.tab} for cross-app context.`
  );
  return shown.attach ? yield* attached(shown.attach) : undefined;
});

/**
 * `jade open` as an Effect. An interactive tmux attach ends the command with
 * tmux's own exit code (a silent `CommandFailed`, 0 included).
 */
const openEffect = Effect.fn("jade.open")(function* (args: OpenArgs, runners: Omit<Runners, "runHerdrTui">) {
  const hub = yield* requireHub(args);
  const { herdrTui } = yield* Backends;
  const backend = pickBackend(Boolean(args.tmux), { ...runners, runHerdrTui: herdrTui });
  const workspace = yield* requireWorkspace(hub, args.group, "Name one: jade open <workspace>.");
  const target = yield* findTarget(hub, workspace);

  intro(`Opening '${workspace}' in ${backend.name}`);
  const failed = (error: unknown) =>
    Effect.fail(new CommandFailed({ message: `Failed to drive ${backend.name}: ${backend.errorText(error)}` }));
  const exitCode = yield* openIn(backend, target).pipe(
    withWork({ workspace }),
    catchCall(failed),
    // The client that gets the terminal failing to start.
    Effect.catchDefect(failed)
  );
  if (exitCode !== undefined) return yield* new CommandFailed({ message: "", silent: true, exitCode });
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
            { runTmux, attachTmux, runRex }
          ),
          { name: "open", signals: "passthrough", backends: { herdrTui: runHerdrTui, fs, config } }
        );
      },
    })
  );
}

export default makeOpenCommand();
