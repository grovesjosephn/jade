import pkg from "../../package.json" with { type: "json" };
import type { FileSystemBackend } from "../adapters/fs-backend.ts";
import type { GitBackend } from "../adapters/git/backend.ts";
import type { GitDiscoveryBackend } from "../adapters/git/discovery.ts";
import type { ConfigBackend } from "./config-backend.ts";
import type { JadeConfig } from "./config.ts";
import { type CommandLocation, homesScope, type PreHubContext } from "./context.ts";
import { type AppReport, type Attention, buildAttention, collectApps } from "./health.ts";
import { currentHubWorkspace, listWorktreeDirs } from "./hub-scan.ts";
import { getCurrentWorkspace, getWorkspacePath } from "./layout.ts";
import { readWorkspaceMeta } from "./workspace-meta.ts";
import { describeStandaloneWorkspaces, type StandaloneWorkspaceReport } from "./workspace-standalone.ts";
import { resolveWorkspace, type ResolvedWorkspace } from "./workspace.ts";

/**
 * What `jade status` and the MCP server's `jade_status` report: the hub, one
 * workspace, or the clones before a hub. Reads only. Each caller words its
 * own refusals ("not found", "not in a hub").
 */

export interface StatusBackends {
  git: GitBackend;
  fs: FileSystemBackend;
  config: ConfigBackend;
  discovery: GitDiscoveryBackend;
}

export type StatusTarget = { view: "hub" } | { view: "workspace"; name: string };

/**
 * Decide whether to report the whole hub or a single workspace.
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
  /** The workspace `cwd` is in, when the caller has checked it's one; worked out from the path otherwise */
  current?: string | null;
}): StatusTarget {
  if (opts.explicitName) return { view: "workspace", name: opts.explicitName };
  if (opts.summary) return { view: "hub" };

  const current = opts.current === undefined ? getCurrentWorkspace(opts.hub, opts.cwd) : opts.current;
  if (current) return { view: "workspace", name: current };

  return { view: "hub" };
}

/** What to report on, before looking at it */
export type StatusSubject =
  | { stage: "standalone"; context: PreHubContext; name?: string }
  | { stage: "hub"; hub: string; config: JadeConfig; target: StatusTarget };

/** From where the caller is (`resolveLocation`) and what it asked for, what to report on */
export async function statusSubject(
  location: Exclude<CommandLocation, { stage: "none" }>,
  opts: { name?: string; summary: boolean; cwd: string },
  { fs, config }: StatusBackends
): Promise<StatusSubject> {
  if (location.stage !== "hub") return { stage: "standalone", context: location, name: opts.name };
  const { hub } = location;
  const jadeConfig = await config.readConfig(hub);
  const current = await currentHubWorkspace(hub, opts.cwd, fs);
  const target = resolveStatusTarget({ hub, explicitName: opts.name, summary: opts.summary, cwd: opts.cwd, current });
  return { stage: "hub", hub, config: jadeConfig, target };
}

/** What was found, before it's printed as text or JSON */
export type StatusReport =
  | { view: "standalone"; context: PreHubContext; workspaces: StandaloneWorkspaceReport[]; explicit: boolean }
  | { view: "hub"; hub: string; orgUrl: string | undefined; workspaces: string[] }
  | {
      view: "workspace";
      hub: string;
      orgUrl: string | undefined;
      workspace: ResolvedWorkspace;
      apps: AppReport[];
      attention: Attention[];
    };

/** The workspace asked for doesn't exist */
export interface StatusNotFound {
  view: "not-found";
  name: string;
  available: string[];
}

/** Gather the report. `full` adds what only the JSON shows (working-tree detail). */
export async function gatherStatus(
  subject: StatusSubject,
  full: boolean,
  { git, fs, discovery }: StatusBackends
): Promise<StatusReport | StatusNotFound> {
  if (subject.stage === "standalone") {
    const { context, name } = subject;
    const all = await describeStandaloneWorkspaces(context, discovery);
    const workspaces = name ? all.filter((w) => w.name === name) : all;
    if (name && workspaces.length === 0) return { view: "not-found", name, available: all.map((w) => w.name) };
    return { view: "standalone", context, workspaces, explicit: Boolean(name) };
  }

  const { hub, config, target } = subject;
  if (target.view === "hub") {
    return { view: "hub", hub, orgUrl: config.orgUrl, workspaces: await listWorktreeDirs(hub, fs) };
  }

  // Checked first because resolveWorkspace puts the name on its spans.
  const found = await fs.pathExists(getWorkspacePath(hub, target.name));
  const workspace = found ? await resolveWorkspace(hub, target.name, fs) : null;
  if (!workspace?.exists) return { view: "not-found", name: target.name, available: await listWorktreeDirs(hub, fs) };

  const meta = await readWorkspaceMeta(workspace.path, fs);
  const apps = await collectApps(hub, workspace, git, fs, config, meta, full);
  return { view: "workspace", hub, orgUrl: config.orgUrl, workspace, apps, attention: buildAttention(workspace, apps) };
}

/**
 * The object `jade status --json` prints and `jade_status` returns. `herdr`
 * is the CLI's own: whether the workspace is open in herdr-tui.
 */
export function statusJson(report: StatusReport, herdr?: object | null): Record<string, unknown> {
  switch (report.view) {
    case "standalone":
      return {
        view: "standalone",
        stage: report.context.stage,
        version: pkg.version,
        scope: homesScope(report.context.homes),
        homes: report.context.homes,
        currentHome: report.context.currentHome,
        current: report.context.current?.name ?? null,
        workspaces: report.workspaces,
        unmanaged: report.context.unmanaged,
      };
    case "hub":
      // `root` and `groups` are the pre-0.4 names, kept so older readers keep working.
      return {
        view: "hub",
        stage: "hub",
        version: pkg.version,
        hub: report.hub,
        root: report.hub,
        orgUrl: report.orgUrl,
        workspaces: report.workspaces,
        groups: report.workspaces,
      };
    case "workspace":
      return {
        view: "workspace",
        stage: "hub",
        version: pkg.version,
        hub: report.hub,
        root: report.hub,
        orgUrl: report.orgUrl,
        workspace: report.workspace.name,
        path: report.workspace.path,
        isMain: report.workspace.isMain,
        ...(herdr ? { herdr } : {}),
        apps: report.apps,
        attention: report.attention,
      };
  }
}
