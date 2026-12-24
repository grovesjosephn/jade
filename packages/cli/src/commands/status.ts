import { defineCommand } from "citty";
import * as Effect from "effect/Effect";
import type { FileSystemBackend } from "../adapters/fs-backend.ts";
import type { GitBackend } from "../adapters/git/backend.ts";
import type { GitDiscoveryBackend } from "../adapters/git/discovery.ts";
import { findTuiWorkspaceByLabel, type HerdrTuiRunner } from "../adapters/herdr-tui.ts";
import type { ConfigBackend } from "../core/config-backend.ts";
import { type PreHubContext, resolveLocation } from "../core/context.ts";
import type { AppReport } from "../core/health.ts";
import { hubArgs } from "../core/hub.ts";
import { gatherStatus, statusJson, type StatusReport, statusSubject } from "../core/status-report.ts";
import type { StandaloneWorkspaceReport } from "../core/workspace-standalone.ts";
import type { ResolvedWorkspace } from "../core/workspace.ts";
import pkg from "../../package.json" with { type: "json" };
import { CommandFailed, HubNotFound } from "../runtime/errors.ts";
import { catchCall, mapCallError } from "../runtime/instrument.ts";
import { spanNames, withWork } from "../runtime/run-context.ts";
import { effectCommand, runCommand } from "../runtime/runtime.ts";
import { CurrentDirectory, HerdrTui, core } from "../runtime/services.ts";

/** The deprecated --root flag still means --summary, with a warning on stderr. */
function warnRoot(value: unknown): void {
  if (value) process.stderr.write("warn --root is deprecated and will be removed; use --summary\n");
}

interface HerdrTuiReport {
  open: boolean;
  focused: boolean;
  workspaceId: string | null;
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

/**
 * Query herdr-tui for whether this workspace is open in the current session. Best
 * effort by design: status must never fail because herdr-tui is unreachable.
 */
const collectHerdrTui = Effect.fn("jade.status.herdr")(function* (workspaceName: string) {
  if (process.env.HERDR_ENV !== "1") return null;
  const herdr = yield* HerdrTui;
  return yield* herdr.run(["workspace", "list"]).pipe(
    Effect.map((listOutput): HerdrTuiReport => {
      const found = findTuiWorkspaceByLabel(listOutput, workspaceName);
      if (!found) return { open: false, focused: false, workspaceId: null };
      return { open: true, focused: found.focused, workspaceId: found.workspaceId };
    }),
    catchCall(() => Effect.succeed(null))
  );
});

const notFound = (name: string, available: string[]) =>
  new CommandFailed({
    raw: true,
    message:
      `jade status: workspace '${name}' not found.\n` +
      (available.length > 0
        ? `  Available: ${available.join(", ")}`
        : `  No workspaces yet. Create one with 'jade new <name>'.`),
  });

interface StatusArgs {
  name?: unknown;
  hub?: unknown;
  workspace?: unknown;
  summary?: unknown;
  root?: unknown;
}

/**
 * `jade status` as an Effect: resolve where we are, then report the hub, one
 * workspace, or the clones before a hub. `full` gathers what only the JSON
 * view shows (working-tree detail, herdr-tui). Refusals are `CommandFailed` or `HubNotFound`.
 */
export const statusReportEffect = Effect.fn("jade.status.report")(function* (args: StatusArgs, full: boolean) {
  const cwd = yield* CurrentDirectory;
  const location = yield* core("resolveLocation", (b) => resolveLocation(args, { fs: b.fs, git: b.discovery, cwd }));
  yield* Effect.annotateCurrentSpan("jade.stage", location.stage);

  if (location.stage === "none") {
    return yield* new HubNotFound({
      raw: true,
      message:
        "jade status: not in a jade hub, a git clone, or a folder of clones.\n" +
        "  Run it inside a clone to start with 'jade new <name>', or make a hub with 'jade init'.",
    });
  }

  const inHub = location.stage === "hub";
  const name = args.name as string | undefined;
  const summary = Boolean(args.summary || args.root);
  // In a hub any other failure reads as `jade status: <error>`, as it always has.
  const gather = Effect.gen(function* () {
    const subject = yield* core("statusSubject", (b) => statusSubject(location, { name, summary, cwd }, b));
    if (inHub && !args.summary) warnRoot(args.root);
    return yield* core("gatherStatus", (b) => gatherStatus(subject, full, b));
  });
  const report = yield* inHub
    ? gather.pipe(mapCallError((error) => new CommandFailed({ raw: true, message: `jade status: ${error}` })))
    : gather;
  if (report.view === "not-found") return yield* notFound(report.name, report.available);
  if (!inHub) warnRoot(args.root);
  if (report.view !== "workspace") return { report, herdr: null };

  const workspace = report.workspace.name;
  yield* Effect.annotateCurrentSpan(spanNames({ workspace }));
  // Only the JSON view carries the full picture, so only it pays for the herdr-tui subprocess.
  const herdr = full ? yield* collectHerdrTui(workspace).pipe(withWork({ workspace })) : null;
  return { report, herdr };
});

function printReport(report: StatusReport): void {
  switch (report.view) {
    case "standalone":
      return printStandaloneStatus(report.context, report.workspaces, report.explicit);
    case "hub":
      return printStatus(report.hub, report.orgUrl, report.workspaces);
    case "workspace":
      return printWorkspaceStatus(report.workspace, report.apps);
  }
}

export function makeStatusCommand(
  git?: GitBackend,
  runHerdrTui?: HerdrTuiRunner,
  fs?: FileSystemBackend,
  config?: ConfigBackend,
  discovery?: GitDiscoveryBackend,
  cwd?: string
) {
  return effectCommand(
    defineCommand({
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
        const asJson = Boolean(args.json);
        await runCommand(
          Effect.map(statusReportEffect(args, asJson), ({ report, herdr }) => {
            if (asJson) console.log(JSON.stringify(statusJson(report, herdr)));
            else printReport(report);
          }),
          { name: "status", backends: { git, herdrTui: runHerdrTui, fs, config, discovery, cwd } }
        );
      },
    })
  );
}

export default makeStatusCommand();
