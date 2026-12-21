import pkg from "../cli/package.json" with { type: "json" };
import { realFileSystemBackend as fs } from "../cli/src/adapters/fs-backend.ts";
import { realGitBackend as git } from "../cli/src/adapters/git-backend.ts";
import { realGitDiscoveryBackend } from "../cli/src/adapters/git-discovery.ts";
import { doctorWorkspace } from "../cli/src/commands/doctor.ts";
import { resolveStatusTarget } from "../cli/src/commands/status.ts";
import { realConfigBackend } from "../cli/src/core/config-backend.ts";
import { homesScope, resolveContext } from "../cli/src/core/context.ts";
import { buildAttention, collectApps } from "../cli/src/core/health.ts";
import { listWorktreeDirs } from "../cli/src/core/layout.ts";
import { locateTarget } from "../cli/src/core/navigation.ts";
import { resolveNavigation } from "../cli/src/core/navigation-hub.ts";
import { resolveWorkspace } from "../cli/src/core/workspace.ts";
import { readWorkspaceMeta } from "../cli/src/core/workspace-meta.ts";
import { describeStandaloneWorkspaces } from "../cli/src/core/workspace-standalone.ts";

const nowhere = "Not in a jade hub, a git clone, or a folder of clones.";

export async function list(cwd: string, apps?: readonly string[]) {
  const provider = await resolveNavigation({}, { cwd, apps });
  if (!provider) throw new Error(nowhere);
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

export async function doctor(cwd: string, name?: string) {
  const context = await resolveContext(cwd);
  if (context.stage !== "hub") throw new Error("Doctor requires a Jade hub.");
  const { hub } = context;
  const available = await listWorktreeDirs(hub);
  const target = name ?? context.workspace;
  if (target && !available.includes(target)) throw new Error(`Workspace '${target}' not found`);
  const workspaces = target ? [target] : available;
  const config = await realConfigBackend.readConfig(hub);
  const entries = [];
  for (const workspace of workspaces) {
    entries.push(...await doctorWorkspace(hub, workspace, git, fs, config, { dryRun: true, addMissing: false }));
  }
  return { hub, root: hub, workspaces, groups: workspaces, dryRun: true, entries };
}

export async function status(cwd: string, name?: string, summary = false) {
  const context = await resolveContext(cwd);
  if (context.stage === "none") throw new Error(nowhere);
  const base = { stage: context.stage, version: pkg.version };
  if (context.stage !== "hub") {
    const all = await describeStandaloneWorkspaces(context, realGitDiscoveryBackend);
    const workspaces = name ? all.filter((w) => w.name === name) : all;
    if (name && !workspaces.length) throw new Error(`Workspace '${name}' not found`);
    return {
      ...base, view: "standalone", scope: homesScope(context.homes), homes: context.homes,
      currentHome: context.currentHome, current: context.current?.name ?? null, workspaces, unmanaged: context.unmanaged,
    };
  }

  const { hub } = context;
  const config = await realConfigBackend.readConfig(hub);
  const target = resolveStatusTarget({ hub, cwd, explicitName: name, summary, current: context.workspace });
  const report = { ...base, hub, root: hub, orgUrl: config.orgUrl, view: target.view };
  if (target.view === "hub") {
    const workspaces = await listWorktreeDirs(hub);
    return { ...report, workspaces, groups: workspaces };
  }
  const workspace = await resolveWorkspace(hub, target.name, fs);
  if (!workspace.exists) throw new Error(`Workspace '${target.name}' not found`);
  const meta = await readWorkspaceMeta(workspace.path, fs);
  const apps = await collectApps(hub, workspace, git, fs, config, meta, true);
  return {
    ...report, workspace: workspace.name, path: workspace.path, isMain: workspace.isMain,
    apps, attention: buildAttention(workspace, apps),
  };
}
