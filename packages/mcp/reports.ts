import pkg from "../cli/package.json" with { type: "json" };
import { doctorWorkspace } from "../cli/src/commands/doctor.ts";
import { resolveStatusTarget } from "../cli/src/commands/status.ts";
import { homesScope, resolveContext } from "../cli/src/core/context.ts";
import { buildAttention, collectApps } from "../cli/src/core/health.ts";
import { getWorkspacePath } from "../cli/src/core/layout.ts";
import { listBareRepos, listWorktreeDirs } from "../cli/src/core/hub-scan.ts";
import { locateTarget } from "../cli/src/core/navigation.ts";
import { resolveNavigation } from "../cli/src/core/navigation-hub.ts";
import { resolveWorkspace } from "../cli/src/core/workspace.ts";
import { readWorkspaceMeta } from "../cli/src/core/workspace-meta.ts";
import { describeStandaloneWorkspaces } from "../cli/src/core/workspace-standalone.ts";
import { requestError } from "./errors.ts";
import type { Project } from "./service.ts";

const nowhere = "Not in a jade hub, a git clone, or a folder of clones.";

export async function context({ cwd, fs, discovery }: Project) {
  const found = await resolveContext(cwd, { fs, git: discovery });
  if (found.stage !== "hub") return found;
  return { ...found, apps: await listBareRepos(found.hub, fs), workspaces: await listWorktreeDirs(found.hub, fs) };
}

export async function list({ cwd, git, fs, discovery, listWorktrees }: Project, apps?: readonly string[]) {
  const provider = await resolveNavigation({}, { cwd, git, fs, discovery, listWorktrees, apps });
  if (!provider) throw requestError(nowhere);
  const targets = await provider.listTargets();
  const current = locateTarget(targets, cwd)?.target.name ?? null;
  return {
    stage: provider.stage,
    scope: provider.scope,
    hub: provider.stage === "hub" ? provider.scope : null,
    current,
    targets: targets.map((t) => ({ ...t, current: t.name === current, dirty: t.apps.some((a) => a.dirty) })),
  };
}

export async function doctor({ cwd, git, fs, config: configFile, discovery }: Project, name?: string, adopt = false) {
  const context = await resolveContext(cwd, { fs, git: discovery });
  if (context.stage !== "hub") throw requestError("Doctor requires a Jade hub.");
  const { hub } = context;
  const available = await listWorktreeDirs(hub, fs);
  const target = name ?? context.workspace;
  if (target && !available.includes(target)) throw requestError(`Workspace '${target}' not found`);
  const workspaces = target ? [target] : available;
  const config = await configFile.readConfig(hub);
  const entries = [];
  for (const workspace of workspaces) {
    entries.push(...await doctorWorkspace(hub, workspace, git, fs, config, { dryRun: true, addMissing: false, adopt }));
  }
  return { hub, root: hub, workspaces, groups: workspaces, dryRun: true, entries };
}

export async function status({ cwd, git, fs, config: configFile, discovery }: Project, name?: string, summary = false) {
  const context = await resolveContext(cwd, { fs, git: discovery });
  if (context.stage === "none") throw requestError(nowhere);
  const base = { stage: context.stage, version: pkg.version };
  if (context.stage !== "hub") {
    const all = await describeStandaloneWorkspaces(context, discovery);
    const workspaces = name ? all.filter((w) => w.name === name) : all;
    if (name && !workspaces.length) throw requestError(`Workspace '${name}' not found`);
    return {
      ...base, view: "standalone", scope: homesScope(context.homes), homes: context.homes,
      currentHome: context.currentHome, current: context.current?.name ?? null, workspaces, unmanaged: context.unmanaged,
    };
  }

  const { hub } = context;
  const config = await configFile.readConfig(hub);
  const target = resolveStatusTarget({ hub, cwd, explicitName: name, summary, current: context.workspace });
  const report = { ...base, hub, root: hub, orgUrl: config.orgUrl, view: target.view };
  if (target.view === "hub") {
    const workspaces = await listWorktreeDirs(hub, fs);
    return { ...report, workspaces, groups: workspaces };
  }
  // Checked first because resolveWorkspace puts the name on its spans.
  const found = await fs.pathExists(getWorkspacePath(hub, target.name));
  const workspace = found ? await resolveWorkspace(hub, target.name, fs) : null;
  if (!workspace?.exists) throw requestError(`Workspace '${target.name}' not found`);
  const meta = await readWorkspaceMeta(workspace.path, fs);
  const apps = await collectApps(hub, workspace, git, fs, config, meta, true);
  return {
    ...report, workspace: workspace.name, path: workspace.path, isMain: workspace.isMain,
    apps, attention: buildAttention(workspace, apps),
  };
}
