import { parseArgs } from "node:util";
import { defineCommand } from "citty";
import { intro, outro, cancel, log, setJsonMode } from "../adapters/ui.ts";
import { type FileSystemBackend, realFileSystemBackend } from "../adapters/fs-backend.ts";
import { type GitBackend, realGitBackend } from "../adapters/git-backend.ts";
import { type WorktreeLister, realWorktreeLister } from "../adapters/git-worktrees.ts";
import { type GitDiscoveryBackend, realGitDiscoveryBackend } from "../adapters/git-discovery.ts";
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
interface ListJson {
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

export function makeListCommand(
  git: GitBackend = realGitBackend,
  fs: FileSystemBackend = realFileSystemBackend,
  listWorktrees: WorktreeLister = realWorktreeLister,
  cwd: string = process.cwd(),
  discovery: GitDiscoveryBackend = realGitDiscoveryBackend
) {
  return defineCommand({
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

      // Citty retains only the final value for a repeated string flag.
      const apps = rawArgs
        ? parseArgs({ args: rawArgs, strict: false, options: { app: { type: "string", multiple: true } } }).values.app
        : args.app === undefined ? undefined : [args.app];
      if (apps && !apps.every((name): name is string => typeof name === "string" && !!name.trim() && !name.startsWith("-"))) {
        cancel("Expected an app name after --app.");
        process.exit(1);
      }
      const provider = await resolveNavigation(args, { git, fs, listWorktrees, cwd, discovery, apps });
      if (!provider) {
        cancel(NOWHERE);
        process.exit(1);
      }

      let targets: NavigationTarget[];
      try {
        targets = await provider.listTargets();
      } catch (error) {
        cancel(`Failed to list: ${error instanceof Error ? error.message : String(error)}`);
        process.exit(1);
      }

      const current = locateTarget(targets, cwd)?.target.name ?? null;

      if (asJson) {
        const out: ListJson = {
          stage: provider.stage,
          scope: provider.scope,
          hub: provider.stage === "hub" ? provider.scope : null,
          current,
          targets: targets.map((t) => ({ ...t, current: t.name === current, dirty: t.apps.some((a) => a.dirty) })),
        };
        console.log(JSON.stringify(out));
        return;
      }

      intro(provider.stage === "hub" ? "Workspaces" : `Workspaces (${provider.stage}: ${provider.scope})`);
      const managed = targets.filter((t) => t.kind !== "unmanaged");
      const unmanaged = targets.filter((t) => t.kind === "unmanaged");

      if (managed.length === 0) log.message("No workspaces found.");
      else log.message(managed.map((t) => renderTarget(t, current)).join("\n\n"));
      if (!apps && provider.stage !== "hub" && !targets.some((t) => t.kind === "workspace")) {
        log.message("No workspaces yet. Make one with 'jade new <name>'.");
      }

      if (unmanaged.length > 0) {
        log.message(
          `Unmanaged worktrees (made outside jade's layout; jade lists them but never changes them)\n${unmanaged
            .map((t) => renderTarget(t, current))
            .join("\n\n")}`
        );
      }
      outro("Done");
    },
  });
}

export default makeListCommand();
