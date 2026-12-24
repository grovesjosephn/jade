import { doctorWorkspace } from "../cli/src/commands/doctor.ts";
import { resolveContext, resolveLocation } from "../cli/src/core/context.ts";
import { listBareRepos, listWorktreeDirs } from "../cli/src/core/hub-scan.ts";
import { locateTarget } from "../cli/src/core/navigation.ts";
import { resolveNavigation } from "../cli/src/core/navigation-hub.ts";
import { gatherStatus, statusJson, statusSubject } from "../cli/src/core/status-report.ts";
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

export async function status(project: Project, name?: string, summary = false) {
  const { cwd, fs, discovery } = project;
  const location = await resolveLocation({}, { cwd, fs, git: discovery });
  if (location.stage === "none") throw requestError(nowhere);
  const report = await gatherStatus(await statusSubject(location, { name, summary, cwd }, project), true, project);
  if (report.view === "not-found") throw requestError(`Workspace '${report.name}' not found`);
  return statusJson(report);
}
