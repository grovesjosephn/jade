import { parseArgs } from "node:util";
import { defineCommand } from "citty";
import * as Effect from "effect/Effect";
import { intro, outro, log, setJsonMode } from "../adapters/ui.ts";
import type { FileSystemBackend } from "../adapters/fs-backend.ts";
import type { GitBackend } from "../adapters/git-backend.ts";
import type { WorktreeLister } from "../adapters/git-worktrees.ts";
import type { GitDiscoveryBackend } from "../adapters/git-discovery.ts";
import { CommandFailed } from "../runtime/errors.ts";
import { attempt, attemptOrDie } from "../runtime/instrument.ts";
import { effectCommand, runCommand } from "../runtime/runtime.ts";
import { CurrentDirectory, Files, Git, GitDiscovery, Worktrees } from "../runtime/services.ts";
import { hubArgs } from "../core/hub.ts";
import { type NavigationProvider, type NavigationTarget, locateTarget } from "../core/navigation.ts";
import { resolveNavigation } from "../core/navigation-hub.ts";

function appLine(app: NavigationTarget["apps"][number]): string {
  const where = app.detached ? `detached${app.head ? ` ${app.head}` : ""}` : (app.branch ?? "unknown branch");
  return `${app.name.padEnd(30)} (${where})${app.dirty ? "  dirty" : ""}`;
}

function renderTarget(target: NavigationTarget, current: string | null): string {
  const marker = target.name === current ? "* " : "  ";
  const label = target.kind === "unmanaged" ? `${target.name}  [unmanaged: ${target.path}]` : `${target.name}/`;
  const suffix = target.kind === "default" ? "  [default]" : "";
  const lines = target.apps.length > 0 ? target.apps.map((a) => `    ${appLine(a)}`) : ["    (empty)"];
  return `${marker}${label}${suffix}\n${lines.join("\n")}`;
}

const NOWHERE = "Not in a jade hub, a git clone, or a folder of clones.";

/** The JSON `jade list --json` prints: one object, for scripts and the herdr-app panel */
export interface ListJson {
  /** hub, parallel, multi, solo or folder */
  stage: NavigationProvider["stage"];
  /** What is listed: the hub, the home clone, or the folder holding the homes */
  scope: string;
  /** The hub's path; null before the hub, where there is none */
  hub: string | null;
  /** Name of the target the current directory is in; null when it's in none */
  current: string | null;
  targets: (NavigationTarget & { current: boolean; dirty: boolean })[];
}

/**
 * The `--app` values of a `jade list` call; undefined without the flag. citty
 * keeps only the last value of a repeated string flag, so the raw arguments
 * are read when there are any.
 */
function appFilter(rawArgs: string[] | undefined, app: string | undefined) {
  const apps = rawArgs
    ? parseArgs({ args: rawArgs, strict: false, options: { app: { type: "string", multiple: true } } }).values.app
    : app === undefined ? undefined : [app];
  return !apps || apps.every((name): name is string => typeof name === "string" && !!name.trim() && !name.startsWith("-"))
    ? Effect.succeed(apps)
    : Effect.fail(new CommandFailed({ message: "Expected an app name after --app." }));
}

/**
 * What `jade list --json` prints, as an Effect over jade's services. `apps`
 * limits it to those apps, before any git call for the others. Fails with
 * `CommandFailed` when there's nothing to list.
 *
 * @public
 */
export const listEffect = Effect.fn("jade.list.report")(function* (
  args: { hub?: unknown; workspace?: unknown },
  apps?: readonly string[]
) {
  const git = yield* Git;
  const files = yield* Files;
  const worktrees = yield* Worktrees;
  const discovery = yield* GitDiscovery;
  const cwd = yield* CurrentDirectory;

  const provider = yield* attemptOrDie("resolveNavigation", () =>
    resolveNavigation(args, {
      git: git.backend,
      fs: files.backend,
      listWorktrees: worktrees.lister,
      cwd,
      discovery: discovery.backend,
      apps,
    })
  );
  if (!provider) return yield* new CommandFailed({ message: NOWHERE });

  const targets = yield* attempt("listTargets", () => provider.listTargets()).pipe(
    Effect.mapError((e) => new CommandFailed({ message: `Failed to list: ${e.message}` }))
  );
  yield* Effect.annotateCurrentSpan({ "jade.stage": provider.stage, "jade.targets": targets.length });

  const current = locateTarget(targets, cwd)?.target.name ?? null;
  const out: ListJson = {
    stage: provider.stage,
    scope: provider.scope,
    hub: provider.stage === "hub" ? provider.scope : null,
    current,
    targets: targets.map((t) => ({ ...t, current: t.name === current, dirty: t.apps.some((a) => a.dirty) })),
  };
  return out;
});

function printList(out: ListJson, filtered: boolean): void {
  intro(out.stage === "hub" ? "Workspaces" : `Workspaces (${out.stage}: ${out.scope})`);
  const managed = out.targets.filter((t) => t.kind !== "unmanaged");
  const unmanaged = out.targets.filter((t) => t.kind === "unmanaged");

  if (managed.length === 0) log.message("No workspaces found.");
  else log.message(managed.map((t) => renderTarget(t, out.current)).join("\n\n"));
  if (!filtered && out.stage !== "hub" && !out.targets.some((t) => t.kind === "workspace")) {
    log.message("No workspaces yet. Make one with 'jade new <name>'.");
  }

  if (unmanaged.length > 0) {
    log.message(
      `Unmanaged worktrees (made outside jade's layout; jade lists them but never changes them)\n${unmanaged
        .map((t) => renderTarget(t, out.current))
        .join("\n\n")}`
    );
  }
  outro("Done");
}

export function makeListCommand(
  git?: GitBackend,
  fs?: FileSystemBackend,
  listWorktrees?: WorktreeLister,
  cwd: string = process.cwd(),
  discovery?: GitDiscoveryBackend
) {
  return effectCommand(
    defineCommand({
      meta: {
        name: "list",
        description: "List workspaces, and worktrees made outside jade's layout",
      },
      args: {
        ...hubArgs,
        app: {
          type: "string",
          description: "Only list worktrees for this app (repeat for multiple apps)",
        },
        json: {
          type: "boolean",
          description: "Print machine-readable JSON instead of plain text",
          default: false,
        },
      },
      async run({ args, rawArgs }) {
        const asJson = args.json as boolean;
        setJsonMode(asJson);
        await runCommand(
          Effect.gen(function* () {
            const apps = yield* appFilter(rawArgs, args.app as string | undefined);
            const out = yield* listEffect(args, apps);
            // The JSON keeps its shape: the provider's targets with `current` and `dirty` added.
            if (asJson) console.log(JSON.stringify(out));
            else printList(out, apps !== undefined);
          }),
          { name: "list", backends: { git, fs, listWorktrees, cwd, discovery } }
        );
      },
    })
  );
}

export default makeListCommand();
