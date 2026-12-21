import { defineCommand } from "citty";
import { currentHubWorkspace, getCurrentWorkspace, listWorktreeDirs } from "../core/layout.ts";
import { resolveWorkspace, type ResolvedWorkspace } from "../core/workspace.ts";
import { readWorkspaceMeta } from "../core/workspace-meta.ts";
import { type GitBackend, realGitBackend } from "../adapters/git-backend.ts";
import { buildAttention, collectApps, type AppReport, type Attention } from "../core/health.ts";
import { type FileSystemBackend, realFileSystemBackend } from "../adapters/fs-backend.ts";
import { type ConfigBackend, realConfigBackend } from "../core/config-backend.ts";
import { defaultRunHerdrTui, findTuiWorkspaceByLabel, type HerdrTuiRunner } from "../adapters/herdr-tui.ts";
import pkg from "../../package.json" with { type: "json" };
import { hubArgs } from "../core/hub.ts";
import { type GitDiscoveryBackend, realGitDiscoveryBackend } from "../adapters/git-discovery.ts";
import { type PreHubContext, homesScope, resolveLocation } from "../core/context.ts";
import { describeStandaloneWorkspaces, type StandaloneWorkspaceReport } from "../core/workspace-standalone.ts";

export type StatusTarget = { view: "hub" } | { view: "workspace"; name: string };

/**
 * Decide whether `jade status` reports the whole hub or a single workspace.
 *
 * Kept pure and exported so the contextual rules are testable without chdir'ing
 * the test process. An explicit name always wins — including over --summary — so
 * `jade status <name>` means the same thing wherever you run it.
 */
export function resolveStatusTarget(opts: {
  hub: string;
  explicitName?: string;
  summary: boolean;
  cwd: string;
  current?: string | null;
}): StatusTarget {
  if (opts.explicitName) return { view: "workspace", name: opts.explicitName };
  if (opts.summary) return { view: "hub" };

  const current = opts.current === undefined ? getCurrentWorkspace(opts.hub, opts.cwd) : opts.current;
  if (current) return { view: "workspace", name: current };

  return { view: "hub" };
}

/** The deprecated --root flag: still means --summary, with a warning on stderr. */
function rootFlag(value: unknown): boolean {
  if (!value) return false;
  process.stderr.write("warn --root is deprecated and will be removed; use --summary\n");
  return true;
}

interface HerdrTuiReport {
  open: boolean;
  focused: boolean;
  workspaceId: string | null;
}

/**
 * Raised for an unknown workspace name so the single catch below can render a
 * helpful message instead of a bare stringified error.
 */
class WorkspaceNotFoundError extends Error {
  constructor(readonly workspaceName: string, readonly available: string[]) {
    super(`workspace '${workspaceName}' not found`);
  }
}

function printStatus(hub: string, orgUrl: string | undefined, workspaces: string[]): void {
  const lines: string[] = [
    `version: ${pkg.version}`,
    `hub: ${hub}`,
  ];
  if (orgUrl) {
    lines.push(`org: ${orgUrl}`);
  }
  lines.push("workspaces:");
  if (workspaces.length === 0) {
    lines.push("  (none)");
  } else {
    for (const name of workspaces) {
      lines.push(`  - ${name}`);
    }
  }
  console.log(lines.join("\n"));
}

function printStatusJson(hub: string, orgUrl: string | undefined, workspaces: string[]): void {
  console.log(
    // `root` and `groups` are the pre-0.4 names, kept so older readers keep working.
    JSON.stringify({ view: "hub", stage: "hub", version: pkg.version, hub, root: hub, orgUrl, workspaces, groups: workspaces })
  );
}

const STAGE_LABELS: Record<PreHubContext["stage"], string> = {
  solo: "one clone, no jade workspaces yet",
  parallel: "one clone with jade workspaces",
  multi: "jade workspaces across several clones",
  folder: "a folder of clones",
};

function appRow(app: StandaloneWorkspaceReport["apps"][number]): string {
  if (!app.present) return `${app.name}  (missing)`;
  const branch = app.detached ? "(detached)" : (app.branch ?? "?");
  const marks = [
    !app.detached && app.branch !== null && app.branch !== app.expectedBranch ? `[expected ${app.expectedBranch}]` : "",
    app.dirty ? "[dirty]" : "",
  ].filter(Boolean);
  return `${app.name}  ${branch}${marks.length > 0 ? `  ${marks.join(" ")}` : ""}`;
}

/**
 * Before the hub: the stage jade inferred, the home clones, jade's workspaces
 * (the current one starred) and worktrees made by hand.
 */
function printStandaloneStatus(context: PreHubContext, workspaces: StandaloneWorkspaceReport[], explicit: boolean): void {
  const lines: string[] = [`version: ${pkg.version}`, `stage: ${context.stage} (${STAGE_LABELS[context.stage]})`];
  lines.push(context.homes.length === 1 ? "home:" : "homes:");
  for (const home of context.homes) {
    lines.push(`  - ${home.name}  ${home.path}  (default branch: ${home.defaultBranch ?? "unknown"})`);
  }
  lines.push("workspaces:");
  if (workspaces.length === 0) lines.push("  (none)");
  for (const w of workspaces) {
    lines.push(`  ${w.current ? "*" : "-"} ${w.name}  ${w.path}`);
    for (const app of w.apps) lines.push(`      ${appRow(app)}`);
  }
  if (!explicit && context.unmanaged.length > 0) {
    lines.push("unmanaged (made outside jade; listed, never changed):");
    for (const u of context.unmanaged) {
      lines.push(`  - ${u.path}  (${u.branch ?? `detached ${u.head.slice(0, 7)}`})`);
    }
  }
  if (context.stage === "solo") {
    lines.push("", "Start a workspace with 'jade new <name>': it goes beside the clone, at <parent>/<name>/<repo>.");
  }
  console.log(lines.join("\n"));
}

/**
 * `view: "standalone"`, never "hub": there is no hub path to report, and
 * readers that look for a hub (the herdr-app mod) must not mistake this for one.
 */
function printStandaloneStatusJson(context: PreHubContext, workspaces: StandaloneWorkspaceReport[]): void {
  console.log(
    JSON.stringify({
      view: "standalone",
      stage: context.stage,
      version: pkg.version,
      scope: homesScope(context.homes),
      homes: context.homes,
      currentHome: context.currentHome,
      current: context.current?.name ?? null,
      workspaces,
      unmanaged: context.unmanaged,
    })
  );
}

/**
 * The workspace name plus the apps actually checked out here, one per line with
 * their branch. Deliberately terse — everything else (working-tree state, env
 * gaps, missing apps, herdr-tui, the actionable `attention` list) stays available
 * via --json rather than crowding the interactive view.
 */
function printWorkspaceStatus(workspace: ResolvedWorkspace, apps: AppReport[]): void {
  const lines: string[] = [`workspace: ${workspace.name}`];
  const installed = apps.filter((app) => app.present);

  if (installed.length === 0) {
    lines.push("  (none)");
  } else {
    const rows = installed.map((app) => ({
      name: app.name,
      branch: app.error ? "(error)" : (app.branch ?? "?"),
      // Only branch-level facts earn a marker here: drift and detachment
      // contradict the branch shown, and `[behind N]` / `[origin?]` say how it
      // stands against the default branch (as of the last fetch).
      marker: [
        app.detached ? "[detached]" : app.drift ? "[drift]" : "",
        app.base && app.base.related && app.base.behind > 0 ? `[behind ${app.base.behind}]` : "",
        app.base && !app.base.related ? "[origin?]" : "",
      ]
        .filter(Boolean)
        .join(" "),
    }));

    const nameWidth = Math.max(...rows.map((r) => r.name.length));
    const branchWidth = Math.max(...rows.map((r) => r.branch.length));

    for (const row of rows) {
      const cells = `  ${row.name.padEnd(nameWidth)}  ${
        row.marker ? row.branch.padEnd(branchWidth) : row.branch
      }`;
      lines.push(row.marker ? `${cells}  ${row.marker}` : cells);
    }
  }

  console.log(lines.join("\n"));
}

function printWorkspaceStatusJson(
  hub: string,
  orgUrl: string | undefined,
  workspace: ResolvedWorkspace,
  apps: AppReport[],
  herdr: HerdrTuiReport | null,
  attention: Attention[]
): void {
  console.log(
    JSON.stringify({
      view: "workspace",
      stage: "hub",
      version: pkg.version,
      hub,
      root: hub,
      orgUrl,
      workspace: workspace.name,
      path: workspace.path,
      isMain: workspace.isMain,
      ...(herdr ? { herdr } : {}),
      apps,
      attention,
    })
  );
}

/**
 * Query herdr-tui for whether this workspace is open in the current session. Best
 * effort by design: status must never fail because herdr-tui is unreachable.
 */
async function collectHerdrTui(
  workspaceName: string,
  runHerdrTui: HerdrTuiRunner
): Promise<HerdrTuiReport | null> {
  if (process.env.HERDR_ENV !== "1") return null;

  try {
    const found = findTuiWorkspaceByLabel(await runHerdrTui(["workspace", "list"]), workspaceName);
    if (!found) return { open: false, focused: false, workspaceId: null };
    return { open: true, focused: found.focused, workspaceId: found.workspaceId };
  } catch {
    return null;
  }
}

export function makeStatusCommand(
  git: GitBackend = realGitBackend,
  runHerdrTui: HerdrTuiRunner = defaultRunHerdrTui,
  fs: FileSystemBackend = realFileSystemBackend,
  config: ConfigBackend = realConfigBackend,
  discovery: GitDiscoveryBackend = realGitDiscoveryBackend,
  cwd?: string
) {
  return defineCommand({
    meta: {
      name: "status",
      description:
        "Show status. Inside a workspace, reports that workspace's apps, branches and gaps; elsewhere in the hub, lists jade version, the hub, org URL and workspaces; before a hub, names the stage, the home clones and jade's workspaces",
    },
    args: {
      name: {
        type: "positional",
        description: "Workspace to report on (defaults to the current workspace, if any)",
        required: false,
      },
      ...hubArgs,
      summary: {
        type: "boolean",
        description: "Show the hub summary even when run from inside a workspace",
        default: false,
      },
      root: {
        type: "boolean",
        description: "Deprecated: use --summary",
        default: false,
      },
      json: {
        type: "boolean",
        description: "Print machine-readable JSON instead of plain text",
        default: false,
      },
    },
    async run({ args }) {
      const location = await resolveLocation(args, { fs, git: discovery, cwd: cwd ?? process.cwd() });

      if (location.stage === "none") {
        console.error(
          "jade status: not in a jade hub, a git clone, or a folder of clones.\n" +
            "  Run it inside a clone to start with 'jade new <name>', or make a hub with 'jade init'."
        );
        process.exit(1);
      }

      if (location.stage !== "hub") {
        const all = await describeStandaloneWorkspaces(location, discovery);
        const name = args.name as string | undefined;
        if (name && !all.some((w) => w.name === name)) {
          console.error(
            `jade status: workspace '${name}' not found.\n` +
              (all.length > 0
                ? `  Available: ${all.map((w) => w.name).join(", ")}`
                : `  No workspaces yet. Create one with 'jade new <name>'.`)
          );
          process.exit(1);
        }
        rootFlag(args.root);
        const shown = name ? all.filter((w) => w.name === name) : all;
        if (args.json) printStandaloneStatusJson(location, shown);
        else printStandaloneStatus(location, shown, Boolean(name));
        return;
      }

      const hub = location.hub;

      try {
        const jadeConfig = await config.readConfig(hub);
        const target = resolveStatusTarget({
          hub,
          explicitName: args.name as string | undefined,
          summary: Boolean(args.summary) || rootFlag(args.root),
          cwd: process.cwd(),
          current: await currentHubWorkspace(hub, process.cwd(), fs),
        });

        if (target.view === "hub") {
          const workspaces = await listWorktreeDirs(hub, fs);
          if (args.json) {
            printStatusJson(hub, jadeConfig.orgUrl, workspaces);
          } else {
            printStatus(hub, jadeConfig.orgUrl, workspaces);
          }
          return;
        }

        const workspace = await resolveWorkspace(hub, target.name, fs);

        if (!workspace.exists) {
          throw new WorkspaceNotFoundError(target.name, await listWorktreeDirs(hub, fs));
        }

        const asJson = args.json as boolean;
        const meta = await readWorkspaceMeta(workspace.path, fs);
        const apps = await collectApps(hub, workspace, git, fs, jadeConfig, meta, asJson);

        if (!asJson) {
          printWorkspaceStatus(workspace, apps);
          return;
        }

        // Only the JSON view carries the full picture, so only it pays for the
        // extra gathering — including the herdr-tui subprocess.
        const herdr = await collectHerdrTui(workspace.name, runHerdrTui);
        printWorkspaceStatusJson(
          hub,
          jadeConfig.orgUrl,
          workspace,
          apps,
          herdr,
          buildAttention(workspace, apps)
        );
      } catch (error) {
        if (error instanceof WorkspaceNotFoundError) {
          console.error(
            `jade status: workspace '${error.workspaceName}' not found.\n` +
              (error.available.length > 0
                ? `  Available: ${error.available.join(", ")}`
                : `  No workspaces yet. Create one with 'jade new <name>'.`)
          );
        } else {
          console.error(`jade status: ${error}`);
        }
        process.exit(1);
      }
    },
  });
}

export default makeStatusCommand();
