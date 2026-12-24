import { defineCommand } from "citty";
import * as Effect from "effect/Effect";
import { intro, outro, log, setJsonMode } from "../adapters/ui.ts";
import type { FileSystemBackend } from "../adapters/fs-backend.ts";
import type { GitBackend } from "../adapters/git/backend.ts";
import type { ConfigBackend } from "../core/config-backend.ts";
import type { JadeConfig } from "../core/config.ts";
import {
  type DoctorEntry,
  type DoctorOptions,
  type DoctorReport,
  doctorReport,
  doctorTargets,
  type FixOutcome,
  repairs,
} from "../core/doctor.ts";
import { currentHubWorkspace, findUnmanagedCheckout, insideUnmanaged, listWorktreeDirs } from "../core/hub-scan.ts";
import { hubArgs, resolveHub } from "../core/hub.ts";
import { CommandFailed, HubNotFound } from "../runtime/errors.ts";
import { spanNames, withWork } from "../runtime/run-context.ts";
import { effectCommand, runCommand } from "../runtime/runtime.ts";
import { Backends, Config, CurrentDirectory, core } from "../runtime/services.ts";

/** `doctorWorkspace`, except that cancelling lets the repair in progress finish and starts no other. */
const doctorWorkspaceEffect = Effect.fnUntraced(function* (
  hub: string,
  name: string,
  config: JadeConfig,
  opts: DoctorOptions
) {
  const { git, fs } = yield* Backends;
  const pending = repairs(hub, name, git, fs, config, opts);
  const entries: DoctorEntry[] = [];
  while (true) {
    const next = yield* core("findProblems", () => pending.next());
    if (next.done) return entries;
    entries.push(...(yield* Effect.uninterruptible(core("fixProblem", next.value))));
  }
});

const ICON: Record<FixOutcome["status"], string> = { fixed: "✔", "would-fix": "→", skipped: "✖" };

interface DoctorArgs {
  name?: unknown;
  dryRun?: unknown;
  addMissing?: unknown;
  adopt?: unknown;
  json?: unknown;
  hub?: unknown;
  workspace?: unknown;
}

/**
 * `jade doctor` as an Effect: find the hub and the workspaces to check, then
 * diagnose and fix each one (a `jade.doctor.workspace` span apiece, its git
 * calls nested under it). Refusals are `CommandFailed` or `HubNotFound`. `onStart` runs once
 * the targets are known, before any fix (the command prints its intro there).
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
  const targets = doctorTargets(allWorkspaces, explicit, current);
  if ("unknown" in targets) {
    return yield* new CommandFailed({ message: `Workspace '${targets.unknown}' not found. See 'jade workspace list'.` });
  }

  const opts = { dryRun: Boolean(args.dryRun), addMissing: Boolean(args.addMissing), adopt: Boolean(args.adopt) };
  const jadeConfig = yield* config.readConfig(hub);
  onStart();

  const entries: DoctorEntry[] = [];
  for (const name of targets.workspaces) {
    const found = yield* doctorWorkspaceEffect(hub, name, jadeConfig, opts).pipe(
      withWork({ workspace: name }),
      Effect.withSpan("jade.doctor.workspace", { attributes: spanNames({ workspace: name }) })
    );
    entries.push(...found);
  }
  return doctorReport(hub, targets.workspaces, opts.dryRun, entries);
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
