import { doctorWorkspace } from "../cli/src/commands/doctor.ts";
import { resolveContext } from "../cli/src/core/context.ts";
import { listWorktreeDirs } from "../cli/src/core/hub-scan.ts";
import { resolveWorkspace } from "../cli/src/core/workspace.ts";
import { planAdoption, writeAdoption } from "../cli/src/core/workspace-adopt.ts";
import { requestError } from "./errors.ts";
import { checkDestination } from "./new.ts";
import type { Project } from "./service.ts";

/**
 * Record a partial workspace's apps as its subset. The metadata file is the
 * only thing written, last, once everything else has been read: `entries` is
 * a preview of the repairs left, never applied here.
 */
export async function adopt({ cwd, git, fs, config: configFile, discovery }: Project, name: string) {
  const context = await resolveContext(cwd, { fs, git: discovery });
  if (context.stage !== "hub") throw requestError("Adopting requires a Jade hub.");
  const { hub } = context;
  // A Git checkout directly under workspace/ isn't listed, so it's refused here too.
  if (!(await listWorktreeDirs(hub, fs)).includes(name)) throw requestError(`Workspace '${name}' not found`);
  const workspace = await resolveWorkspace(hub, name, fs);
  if (workspace.isMain) throw requestError("main can't be adopted: it holds every app on its default branch.");
  await checkDestination(workspace.path, []);

  const plan = await planAdoption(workspace, fs);
  const found = await doctorWorkspace(hub, name, git, fs, await configFile.readConfig(hub), {
    dryRun: true, addMissing: false, adopt: true,
  });
  const report = { hub, workspace: name, path: workspace.path, entries: found.filter((e) => e.kind !== "adopt") };
  if (!plan.ok) return { ...report, adopted: false, reason: plan.reason };
  await writeAdoption(workspace, plan, fs);
  return { ...report, adopted: true, branches: plan.meta.branches };
}
