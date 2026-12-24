import { defineCommand } from "citty";
import * as Effect from "effect/Effect";
import { requireHub } from "../core/require-hub.ts";
import { CommandFailed } from "../runtime/errors.ts";
import { catchCall } from "../runtime/instrument.ts";
import { effectCommand, runCommand } from "../runtime/runtime.ts";
import { Files, Git, core } from "../runtime/services.ts";
import { basename, resolve } from "path";
import { intro, outro, log, spinner, setJsonMode } from "../adapters/ui.ts";
import { getBarePath } from "../core/layout.ts";
import { isUsableName } from "../core/names.ts";
import { adoptEnv, copyEnvToWorktree } from "../core/env.ts";
import {
  type ImportJob,
  type ImportStep,
  importApp,
  overlapProblem,
  prepareImport,
  recordImport,
  undoImport,
} from "../core/import.ts";
import { importBlockers, importNotes } from "../core/import-check.ts";
import type { GitBackend } from "../adapters/git/backend.ts";
import { type CarriedWork, originOf } from "../adapters/git/import.ts";
import type { ImportCheck } from "../adapters/git/import-check.ts";
import type { FileSystemBackend } from "../adapters/fs-backend.ts";
import type { ConfigBackend } from "../core/config-backend.ts";
import { hubArgs } from "../core/hub.ts";
import { withWork } from "../runtime/run-context.ts";

/** The comparison part of `jade import --json` output, shared by every mode */
function checkJson(check: ImportCheck) {
  const blockers = importBlockers(check);
  return { safeToRemove: blockers.length === 0, blockers, notes: importNotes(check), check };
}

const removeCommand = (source: string, app: string) => `jade import ${source} --name ${app} --remove-source`;

/** Print a check's blockers and notes; returns whether the source is safe to delete */
function reportCheck(check: ImportCheck): boolean {
  const blockers = importBlockers(check);
  for (const b of blockers) log.warn(`Only in the source: ${b}`);
  for (const n of importNotes(check)) log.info(n);
  return blockers.length === 0;
}

export interface ImportArgs {
  path: string;
  name?: string;
  branch?: string;
  group?: string;
  check?: boolean;
  "remove-source"?: boolean;
  json?: boolean;
  hub?: unknown;
  workspace?: unknown;
}

const refuse = (message: string) => new CommandFailed({ message });

/** `--check` and `--remove-source`: compare the source with its import, and delete it if nothing would be lost */
const compareSource = Effect.fn("jade.import.compare")(function* (
  hub: string,
  source: string,
  app: string,
  args: ImportArgs
) {
  const git = yield* Git;
  const files = yield* Files;
  const removing = Boolean(args["remove-source"]);
  const bare = resolve(getBarePath(hub), app);
  if (!isUsableName(app) || !(yield* files.pathExists(bare))) {
    return yield* refuse(`No app '${app}' in .bare/ to compare ${source} with; pass --name <app>`);
  }
  intro(`Comparing ${source} with ${app}`);
  const check = yield* git.checkImport(source, bare).pipe(withWork({ app }));
  const safe = reportCheck(check);
  if (removing && safe) yield* files.remove(source);

  if (args.json) {
    console.log(
      JSON.stringify({
        mode: removing ? "remove-source" : "check",
        app,
        source,
        bare,
        removed: removing && safe,
        ...checkJson(check),
        next: safe && !removing ? [removeCommand(source, app)] : [],
      })
    );
    // The report says what's wrong; only the exit code is left.
    if (!safe) return yield* new CommandFailed({ message: "", silent: true });
    return;
  }
  if (!safe) {
    return yield* refuse(
      removing
        ? `Not removed: ${source} has work the import doesn't`
        : `${source} has work the import doesn't; deleting it would lose it`
    );
  }
  if (removing) {
    outro(`Removed ${source}`);
    return;
  }
  const what = importNotes(check).length > 0 ? "Only what's listed above, which jade never copies, is" : "Nothing is";
  outro(`${what} left only in ${source}. Delete it with: ${removeCommand(source, app)}`);
});

/** Make the bare repo and worktrees. A failure undoes them before the command refuses. */
const copyIntoHub = Effect.fnUntraced(function* (job: ImportJob) {
  const { app, source, workspace } = job;
  const steps: Record<ImportStep, string> = {
    bare: `Copying branches and tags into .bare/${app}`,
    main: `Creating main/${app}`,
    workspace: `Creating workspace/${workspace?.name}/${app}`,
    work: `Moving uncommitted work`,
  };
  const s = spinner();
  const onStep = (step: ImportStep) => (step === "bare" ? s.start(steps.bare) : s.message(steps[step]));
  const carried = yield* core("importApp", (b) => importApp(job, b, onStep)).pipe(
    catchCall((error) =>
      Effect.gen(function* () {
        s.stop(`Import failed; undoing`);
        yield* core("undoImport", (b) => undoImport(job, b));
        return yield* refuse(`${error}\n  ${source.root} was not changed.`);
      })
    )
  );
  s.stop(`Imported ${app}`);
  return carried;
});

function reportImported({ app, source, defaultBranch, workspace }: ImportJob, carried: CarriedWork | null): void {
  log.success(`main/${app} on '${defaultBranch}'`);
  if (workspace) {
    log.success(
      `workspace/${workspace.name}/${app} on '${workspace.branch}'` + (workspace.newBranch ? ` (new, from HEAD)` : "")
    );
  }
  if (carried) {
    const parts = [
      carried.tracked ? "staged and unstaged changes" : null,
      carried.untracked.length > 0 ? `${carried.untracked.length} untracked file(s)` : null,
    ].filter(Boolean);
    if (parts.length > 0) log.success(`Moved ${parts.join(" and ")}`);
  }
  if (!originOf(source)) {
    log.info(`No origin remote: ${app} is local only. Run 'jade publish ${app}' when ready.`);
  }
  if (source.hasSubmodules) {
    log.warn(`Submodules aren't set up; run 'git submodule update --init' in each worktree`);
  }
}

/** What `jade import --json` prints after an import */
function importJson(job: ImportJob, carried: CarriedWork | null, check: ImportCheck) {
  const { app, source, workspace } = job;
  const published = originOf(source) !== null;
  const comparison = checkJson(check);
  const workspaceJson = workspace && {
    name: workspace.name,
    path: workspace.appPath,
    branch: workspace.branch,
    newBranch: workspace.newBranch,
  };
  return {
    mode: "import",
    app,
    source: source.root,
    bare: job.barePath,
    main: { path: job.mainPath, branch: job.defaultBranch },
    workspace: workspaceJson,
    // The pre-0.4 name for `workspace`, kept so older readers keep working.
    group: workspaceJson,
    carried: carried && { tracked: carried.tracked, untracked: carried.untracked },
    remotes: source.remotes.map((r) => r.name),
    published,
    submodules: source.hasSubmodules,
    ...comparison,
    next: [
      ...(workspace ? [`cd ${workspace.appPath}`] : []),
      ...(published ? [] : [`jade publish ${app}`]),
      ...(source.hasSubmodules ? ["git submodule update --init"] : []),
      ...(comparison.safeToRemove ? [removeCommand(source.root, app)] : []),
    ],
  };
}

/** The import itself, from the first write to the report */
const runImport = Effect.fnUntraced(function* (job: ImportJob, asJson: boolean) {
  const { hub, app, source, workspace } = job;
  const git = yield* Git;
  intro(`Importing ${app} from ${source.root}`);
  const carried = yield* copyIntoHub(job);
  yield* core("recordImport", (b) => recordImport(job, b));

  // .env is gitignored, so it isn't part of the carried work.
  if (yield* core("adoptEnv", (b) => adoptEnv(hub, app, source.root, b.fs))) {
    log.success(`Stored ${app}'s .env in .env/${app}/`);
  }
  for (const path of workspace ? [job.mainPath, workspace.appPath] : [job.mainPath]) {
    yield* core("copyEnvToWorktree", (b) => copyEnvToWorktree(hub, app, path, b.fs));
  }
  reportImported(job, carried);

  // Same comparison as --check, so the source's leftovers are listed now.
  const check = yield* git.checkImport(source.root, job.barePath);
  const safe = reportCheck(check);
  if (asJson) {
    console.log(JSON.stringify(importJson(job, carried, check)));
    return;
  }
  const next = workspace ? `\nNext: cd workspace/${workspace.name}/${app}` : "";
  outro(
    safe
      ? `${source.root} is unchanged. Once the import builds, delete it with: ${removeCommand(source.root, app)}${next}`
      : `${source.root} is unchanged, and has work the import doesn't (listed above): keep it until that's dealt with.${next}`
  );
});

/**
 * `jade import` as an Effect. `runImport` is uninterruptible: a Ctrl-C reaches
 * git, the failure undoes the half-made app, and only then does jade stop.
 */
const importEffect = Effect.fn("jade.import")(function* (args: ImportArgs) {
  const hub = yield* requireHub(args);
  const git = yield* Git;

  const sourcePath = resolve(args.path);
  const source = yield* git.inspectImportSource(sourcePath);
  if (!source) return yield* refuse(`${sourcePath} isn't inside a git working copy`);
  const overlap = overlapProblem(hub, source.root);
  if (overlap) return yield* refuse(overlap);
  const app = args.name ?? basename(source.root);

  if (args.check || args["remove-source"]) return yield* compareSource(hub, source.root, app, args);

  const prepared = yield* core("prepareImport", (b) =>
    prepareImport(hub, source, app, { branch: args.branch, workspace: args.group }, b)
  );
  if (!prepared.ok) return yield* refuse(prepared.reason);
  yield* Effect.uninterruptible(runImport(prepared.job, Boolean(args.json)).pipe(withWork({ app })));
});

export function makeImportCommand(git?: GitBackend, fs?: FileSystemBackend, config?: ConfigBackend) {
  return effectCommand(
    defineCommand({
      meta: {
        name: "import",
        description:
          "Import an existing local clone as an app: bare repo, main/ worktree, and its current branch and uncommitted work in a workspace",
      },
      args: {
        path: {
          type: "positional",
          description: "Path to the git working copy to import",
          required: true,
        },
        name: {
          type: "string",
          description: "App name (defaults to the directory name)",
        },
        branch: {
          type: "string",
          alias: "b",
          description: "Default branch for main/ (detected from origin/HEAD, then main/master)",
        },
        group: {
          type: "string",
          alias: "g",
          description: "Workspace for the current branch and uncommitted work (default: named after the branch)",
        },
        ...hubArgs,
        check: {
          type: "boolean",
          description:
            "Don't import: compare <path> with its existing import and list what deleting it would lose (exits 1 if anything)",
        },
        "remove-source": {
          type: "boolean",
          description: "Don't import: run --check, and delete <path> only if nothing would be lost",
        },
        json: {
          type: "boolean",
          description: "Print the result as one JSON object instead of text; errors go to stderr as {\"error\":{...}}",
        },
      },
      async run({ args }) {
        setJsonMode(Boolean(args.json));
        await runCommand(importEffect(args as unknown as ImportArgs), {
          name: "import",
          backends: { git, fs, config },
        });
      },
    })
  );
}

export default makeImportCommand();
