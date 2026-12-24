import { defineCommand } from "citty";
import { resolve } from "path";
import * as Effect from "effect/Effect";
import { intro, outro, log, setJsonMode } from "../adapters/ui.ts";
import { currentHubWorkspace, findUnmanagedCheckout, getBarePath, insideUnmanaged, listWorktreeDirs } from "../core/layout.ts";
import { resolveWorkspace, type ResolvedWorkspace } from "../core/workspace.ts";
import type { GitBackend } from "../adapters/git-backend.ts";
import type { FileSystemBackend } from "../adapters/fs-backend.ts";
import type { ConfigBackend } from "../core/config-backend.ts";
import { CommandFailed, HubNotFound } from "../runtime/errors.ts";
import { effectCommand, runCommand } from "../runtime/runtime.ts";
import { Config, CurrentDirectory, core } from "../runtime/services.ts";
import { readWorkspaceMeta } from "../core/workspace-meta.ts";
import { planAdoption, writeAdoption } from "../core/workspace-adopt.ts";
import { copyEnvToWorktree } from "../core/env.ts";
import { buildAttention, collectApps, type AppReport, type Attention } from "../core/health.ts";
import type { JadeConfig } from "../core/config.ts";
import { hubArgs, resolveHub } from "../core/hub.ts";
import { inWork, spanNames, withWork } from "../runtime/run-context.ts";

type FixOutcome =
  | { status: "fixed"; detail: string }
  | { status: "would-fix"; detail: string }
  | { status: "skipped"; detail: string };

export interface DoctorEntry {
  workspace: string;
  /** The pre-0.4 name for `workspace`, kept so older readers keep working. */
  group: string;
  app: string;
  kind: Attention["kind"] | "adopt";
  message: string;
  outcome: FixOutcome;
}

interface FixContext {
  hub: string;
  workspace: ResolvedWorkspace;
  git: GitBackend;
  fs: FileSystemBackend;
  dryRun: boolean;
  addMissing: boolean;
}

/**
 * Put a detached app, or a drifted app in `main`, back on the branch its
 * workspace expects.
 *
 * Refuses when the worktree is dirty (checkout could carry or clash with the
 * changes) and when the target branch is checked out in another worktree —
 * which is usually *why* the app drifted, and git would refuse anyway.
 */
async function fixBranch(ctx: FixContext, app: AppReport): Promise<FixOutcome> {
  const target = app.expectedBranch;
  if (!target) return { status: "skipped", detail: "no expected branch for this workspace" };

  if (app.tree && !app.tree.clean) {
    return {
      status: "skipped",
      detail: `uncommitted changes; commit or stash, then: jade checkout ${target} --app ${app.name}`,
    };
  }

  const bareRepoPath = resolve(getBarePath(ctx.hub), app.name);
  const holder = (await ctx.git.worktreeList(bareRepoPath)).find(
    (wt) => wt.branch === target && resolve(wt.path) !== resolve(app.path)
  );
  if (holder) {
    return { status: "skipped", detail: `'${target}' is checked out at ${holder.path}; free it there first` };
  }

  if (ctx.dryRun) return { status: "would-fix", detail: `checkout ${target}` };
  try {
    await ctx.git.checkout(app.path, target);
    return { status: "fixed", detail: `checked out ${target}` };
  } catch (error) {
    return { status: "skipped", detail: `checkout ${target} failed: ${error}` };
  }
}

async function fixMissingWorktree(ctx: FixContext, app: AppReport): Promise<FixOutcome> {
  const branch = app.expectedBranch ?? ctx.workspace.name;
  if (!ctx.addMissing) {
    return { status: "skipped", detail: `pass --add-missing, or: jade new ${ctx.workspace.name} --apps ${app.name}` };
  }
  if (ctx.dryRun) return { status: "would-fix", detail: `add worktree on ${branch}` };
  try {
    const actual = await ctx.git.worktreeAdd(resolve(getBarePath(ctx.hub), app.name), app.path, branch);
    await copyEnvToWorktree(ctx.hub, app.name, app.path, ctx.fs);
    return {
      status: "fixed",
      detail: actual && actual !== branch ? `added worktree on ${actual} (${branch} was taken)` : `added worktree on ${branch}`,
    };
  } catch (error) {
    return { status: "skipped", detail: `could not add worktree: ${error}` };
  }
}

async function fixMissingEnv(ctx: FixContext, app: AppReport): Promise<FixOutcome> {
  if (ctx.dryRun) return { status: "would-fix", detail: "copy .env" };
  const copied = await copyEnvToWorktree(ctx.hub, app.name, app.path, ctx.fs);
  return copied ? { status: "fixed", detail: "copied .env" } : { status: "skipped", detail: "could not copy .env" };
}

/**
 * Diagnose one workspace and apply the safe fixes. Each attention kind maps to a
 * direct function call — the `fix` strings `jade status --json` prints are
 * for humans, not something to shell out.
 */
export async function doctorWorkspace(
  hub: string,
  workspaceName: string,
  git: GitBackend,
  fs: FileSystemBackend,
  config: JadeConfig,
  opts: { dryRun: boolean; addMissing: boolean; adopt?: boolean }
): Promise<DoctorEntry[]> {
  const workspace = await resolveWorkspace(hub, workspaceName, fs);
  let meta = await readWorkspaceMeta(workspace.path, fs);
  const entries: DoctorEntry[] = [];

  // A workspace made before subset metadata existed expects every app. Adopt the
  // apps it holds as its subset, then diagnose against that.
  const adoption = opts.adopt ? await planAdoption(workspace, fs) : null;
  if (adoption?.ok) {
    const kept = Object.keys(adoption.meta.branches).length;
    if (!opts.dryRun) await writeAdoption(workspace, adoption, fs);
    meta = adoption.meta;
    entries.push({
      workspace: workspaceName,
      group: workspaceName,
      app: "(workspace)",
      kind: "adopt",
      message: `holds ${kept} of ${adoption.total} apps; the rest are reported missing`,
      outcome: {
        status: opts.dryRun ? "would-fix" : "fixed",
        detail: `${opts.dryRun ? "record" : "recorded"} ${kept} app${kept === 1 ? "" : "s"} as the workspace's subset (.jade-group.json)`,
      },
    });
  }

  const apps = await collectApps(hub, workspace, git, fs, config, meta, true);
  const attention = buildAttention(workspace, apps);
  const ctx: FixContext = { hub, workspace: workspace, git, fs, dryRun: opts.dryRun, addMissing: opts.addMissing };

  for (const item of attention) {
    // Not publishing yet, or a branch that's behind the default one, is a
    // choice or a fact, not a fault doctor should keep failing on.
    if (item.kind === "unpublished" || item.kind === "behind-default") continue;
    const app = apps.find((a) => a.name === item.app)!;
    const work = { workspace: workspaceName, app: item.app };
    let outcome: FixOutcome;
    switch (item.kind) {
      case "branch-drift":
      case "detached-head":
        outcome = await inWork(work, () => fixBranch(ctx, app));
        break;
      case "missing-worktree":
        outcome = await inWork(work, () => fixMissingWorktree(ctx, app));
        break;
      case "missing-env":
        outcome = await inWork(work, () => fixMissingEnv(ctx, app));
        break;
      case "git-error":
        outcome = { status: "skipped", detail: "inspect the worktree by hand" };
        break;
      case "origin-mismatch":
        // Which remote is right is the user's call; doctor only points at it.
        outcome = { status: "skipped", detail: `check the remote by hand: git remote -v in .bare/${item.app}` };
        break;
    }
    entries.push({ workspace: workspaceName, group: workspaceName, app: item.app, kind: item.kind, message: item.message, outcome });
  }
  return entries;
}

const ICON: Record<FixOutcome["status"], string> = { fixed: "✔", "would-fix": "→", skipped: "✖" };

export interface DoctorArgs {
  name?: unknown;
  dryRun?: unknown;
  addMissing?: unknown;
  adopt?: unknown;
  json?: unknown;
  hub?: unknown;
  workspace?: unknown;
}

/** What `jade doctor --json` prints */
export interface DoctorReport {
  hub: string;
  root: string;
  workspaces: string[];
  groups: string[];
  dryRun: boolean;
  entries: DoctorEntry[];
}

/**
 * `jade doctor` as an Effect: find the hub and the workspaces to check, then
 * diagnose and fix each one (a `jade.doctor.workspace` span apiece, its git
 * calls nested under it). Refusals are `CommandFailed` or `HubNotFound`. `onStart` runs once
 * the targets are known, before any fix (the command prints its intro there).
 *
 * @public
 */
export const doctorEffect = Effect.fn("jade.doctor.report")(function* (
  args: DoctorArgs,
  onStart: () => void = () => {}
) {
  const config = yield* Config;
  const cwd = yield* CurrentDirectory;
  const hub = yield* core("resolveHub", (b) => resolveHub(args, b.fs, cwd));
  if (!hub) return yield* new HubNotFound({ message: `Not in a jade hub. Run 'jade init' first.` });

  const allWorkspaces = yield* core("listWorktreeDirs", (b) => listWorktreeDirs(hub, b.fs));
  const explicit = args.name as string | undefined;
  const current = yield* core("currentHubWorkspace", (b) => currentHubWorkspace(hub, cwd, b.fs));
  // Checking every workspace is harmless from anywhere; repairing them all isn't
  // what someone inside a checkout of their own asked for.
  if (!explicit && !current && !args.dryRun) {
    const checkout = yield* core("findUnmanagedCheckout", (b) => findUnmanagedCheckout(hub, cwd, b.fs));
    if (checkout) {
      return yield* new CommandFailed({
        message: insideUnmanaged(checkout, "Name one: jade doctor <workspace>, or check them all with --dry-run."),
      });
    }
  }
  const targets = explicit ? [explicit] : current ? [current] : allWorkspaces;

  for (const name of targets) {
    if (!allWorkspaces.includes(name)) {
      return yield* new CommandFailed({ message: `Workspace '${name}' not found. See 'jade workspace list'.` });
    }
  }

  const opts = { dryRun: Boolean(args.dryRun), addMissing: Boolean(args.addMissing), adopt: Boolean(args.adopt) };
  const jadeConfig = yield* config.readConfig(hub);
  onStart();

  const entries: DoctorEntry[] = [];
  for (const name of targets) {
    const found = yield* core("doctorWorkspace", (b) => doctorWorkspace(hub, name, b.git, b.fs, jadeConfig, opts)).pipe(
      withWork({ workspace: name }),
      Effect.withSpan("jade.doctor.workspace", { attributes: spanNames({ workspace: name }) })
    );
    entries.push(...found);
  }
  return { hub, root: hub, workspaces: targets, groups: targets, dryRun: opts.dryRun, entries } satisfies DoctorReport;
});

function printDoctor(report: DoctorReport): void {
  const { entries, workspaces: targets } = report;
  if (entries.length === 0) {
    log.success(`No problems in ${targets.length === 1 ? `'${targets[0]}'` : `${targets.length} workspaces`}`);
  } else {
    for (const name of targets) {
      const forWorkspace = entries.filter((e) => e.workspace === name);
      if (forWorkspace.length === 0) continue;
      log.message(
        `${name}\n` +
          forWorkspace
            .map((e) => `  ${ICON[e.outcome.status]} ${e.app}: ${e.message}\n      ${e.outcome.detail}`)
            .join("\n")
      );
    }
  }
  const fixed = entries.filter((e) => e.outcome.status === "fixed").length;
  const would = entries.filter((e) => e.outcome.status === "would-fix").length;
  const unresolved = entries.filter((e) => e.outcome.status === "skipped").length;
  const parts = [
    fixed ? `${fixed} fixed` : "",
    would ? `${would} would be fixed` : "",
    unresolved ? `${unresolved} need attention` : "",
  ].filter(Boolean);
  outro(parts.length > 0 ? parts.join(", ") : `All clear`);
}

export function makeDoctorCommand(git?: GitBackend, fs?: FileSystemBackend, config?: ConfigBackend) {
  return effectCommand(
    defineCommand({
      meta: {
        name: "doctor",
        description:
          "Find and fix workspace problems: branch drift, detached HEADs, missing .env files and (with --add-missing) missing worktrees. With --adopt, record a partial workspace's apps as its subset",
      },
      args: {
        name: {
          type: "positional",
          description: "Workspace to check (defaults to the current workspace; every workspace when run outside one)",
          required: false,
        },
        dryRun: {
          type: "boolean",
          description: "Show what would be fixed without changing anything",
          default: false,
        },
        addMissing: {
          type: "boolean",
          description: "Also create worktrees for apps missing from a workspace",
          default: false,
        },
        adopt: {
          type: "boolean",
          description:
            "For a default-shape workspace that holds only some of the hub's apps, record those apps as its subset so the rest stop being reported missing",
          default: false,
        },
        json: {
          type: "boolean",
          description: "Print machine-readable JSON instead of plain text",
          default: false,
        },
        ...hubArgs,
      },
      async run({ args }) {
        const asJson = Boolean(args.json);
        const program = Effect.gen(function* () {
          const report = yield* doctorEffect(args, () => {
            setJsonMode(asJson);
            if (!asJson) intro(args.dryRun ? `jade doctor (dry run)` : `jade doctor`);
          });
          if (asJson) console.log(JSON.stringify(report));
          else printDoctor(report);
          // Non-zero while anything is still wrong, including what a dry run
          // would fix, so `jade doctor --dry-run` works as a check.
          if (report.entries.some((e) => e.outcome.status !== "fixed")) {
            return yield* new CommandFailed({ message: "problems remain", silent: true });
          }
        });
        await runCommand(program, { name: "doctor", backends: { git, fs, config } });
      },
    })
  );
}

export default makeDoctorCommand();
