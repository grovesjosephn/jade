import { defineCommand } from "citty";
import * as Effect from "effect/Effect";
import { CommandFailed } from "../../runtime/errors.ts";
import { attempt, attemptOrDie } from "../../runtime/instrument.ts";
import { effectCommand, runCommand } from "../../runtime/runtime.ts";
import { Files, Git, GitDiscovery } from "../../runtime/services.ts";
import { intro, outro, log } from "../../adapters/ui.ts";
import { currentHubWorkspace, listBareRepos } from "../../core/layout.ts";
import type { GitBackend } from "../../adapters/git-backend.ts";
import type { FileSystemBackend } from "../../adapters/fs-backend.ts";
import { resolveHub } from "../../core/hub.ts";
import { addAppToWorkspace, workspaceNewArgs } from "../../core/workspace-apps.ts";
import type { GitDiscoveryBackend } from "../../adapters/git-discovery.ts";
import { resolveContext } from "../../core/context.ts";
import { addToStandaloneWorkspace, planStandaloneAdd } from "../../core/standalone-add.ts";

/** `--repo <name>` with no hub: a clone beside the current jade workspace's clones */
const addRepoBeforeHub = Effect.fn("jade.workspace.add.standalone")(function* (repo: string, cwd: string) {
  const git = yield* Git;
  const files = yield* Files;
  const discovery = yield* GitDiscovery;
  const fs = files.backend;
  const context = yield* attemptOrDie("resolveContext", () => resolveContext(cwd, { fs, git: discovery.backend }));
  if (context.stage === "none" || context.stage === "hub") {
    return yield* new CommandFailed({ message: `Not in a jade hub or a jade workspace. Run this from inside a workspace.` });
  }
  const plan = yield* attemptOrDie("planStandaloneAdd", () =>
    planStandaloneAdd(context, { input: repo, cwd, accept: "name" }, { fs, discovery: discovery.backend })
  );
  if (!plan.ok) return yield* new CommandFailed({ message: plan.reason });
  intro(`Adding ${repo} to workspace '${plan.workspace.name}'`);
  const result = yield* Effect.uninterruptible(
    attemptOrDie("addToStandaloneWorkspace", () =>
      addToStandaloneWorkspace(plan, { git: git.backend, fs, discovery: discovery.backend })
    )
  );
  if (!result.ok) {
    return yield* new CommandFailed({
      message: `Could not add ${repo} to '${plan.workspace.name}': ${result.reason}`,
    });
  }
  log.success(`Added ${result.app.path} on '${result.app.branch}'`);
  if (result.app.envCopied) log.success(`Copied .env for: ${repo}`);
  outro(`Done`);
});

export const WORKSPACE_ADD_DEPRECATED =
  "warn jade workspace add <name> is deprecated: use 'jade new <name>'. " +
  "At 1.0 'jade workspace add <app>' will add a repo to the current workspace; " +
  "'jade workspace add --repo <app>' does that now.\n";

/**
 * `jade workspace add`. Today it still creates a workspace, as it always did, and says
 * on stderr (so `--json` and stdout stay clean) that `jade new` is the new spelling.
 * `--repo <app>` is the meaning it takes at 1.0: put an app that's already in the hub into
 * the current workspace.
 *
 * Creating is done by `createWorkspace` (the `workspace new` command), handed in by the
 * registry because commands don't import each other.
 */
/** `jade workspace add`'s own cases: its refusals, and `--repo <app>` */
const workspaceAddEffect = Effect.fn("jade.workspace.add")(function* (
  args: { name?: unknown; repo?: string; hub?: unknown; workspace?: unknown },
  cwd: string = process.cwd()
) {
  const repo = args.repo;
  if (repo === undefined) {
    return yield* new CommandFailed({
      message: `Missing workspace name. Use 'jade new <name>', or 'jade workspace add --repo <app>' to add an app here.`,
    });
  }
  if (args.name) {
    return yield* new CommandFailed({
      message: `--repo adds an app to the current workspace; it doesn't take a workspace name ('${args.name}').`,
    });
  }
  const git = yield* Git;
  const files = yield* Files;
  const hub = yield* attemptOrDie("resolveHub", () => resolveHub(args, files.backend, cwd));
  if (!hub) {
    const discovery = yield* GitDiscovery;
    const canonical = yield* attemptOrDie("canonical", () => discovery.backend.canonical(cwd));
    return yield* addRepoBeforeHub(repo, canonical);
  }
  const bareRepos = yield* attemptOrDie("listBareRepos", () => listBareRepos(hub, files.backend));
  if (!bareRepos.includes(repo)) {
    return yield* new CommandFailed({
      message:
        `App '${repo}' isn't in this hub. ` +
        (bareRepos.length > 0 ? `Available: ${bareRepos.join(", ")}. ` : "") +
        `Register a new one with 'jade add <repo>'.`,
    });
  }
  const workspace = yield* attemptOrDie("currentHubWorkspace", () => currentHubWorkspace(hub, cwd, files.backend));
  if (!workspace || workspace === "main") {
    return yield* new CommandFailed({
      message: `Run this from inside a workspace (workspace/<name>/), not main/ or the hub root.`,
    });
  }

  intro(`Adding ${repo} to workspace '${workspace}'`);
  const result = yield* Effect.uninterruptible(
    attempt("addAppToWorkspace", () => addAppToWorkspace(hub, workspace, repo, git.backend, files.backend)).pipe(
      Effect.mapError((e) => new CommandFailed({ message: `Could not add ${repo} to '${workspace}': ${e.cause}` }))
    )
  );
  if (result.status === "present") {
    return yield* new CommandFailed({ message: `'${repo}' is already in workspace '${workspace}'` });
  }
  log.success(`Added ${repo} to workspace/${workspace}/ on '${result.branch}'`);
  if (result.envCopied) log.success(`Copied .env for: ${repo}`);
  outro(`Done`);
});

export function makeWorkspaceAddCommand(
  createWorkspace: { run?: (ctx: never) => unknown },
  git?: GitBackend,
  fs?: FileSystemBackend,
  deps: { cwd?: string; discovery?: GitDiscoveryBackend } = {}
) {
  return effectCommand(
    defineCommand({
      meta: {
        name: "add",
        description: "Deprecated spelling of `workspace new`; `--repo <app>` adds an app to the current workspace",
      },
      args: {
        ...workspaceNewArgs,
        name: { ...workspaceNewArgs.name, required: false },
        repo: {
          type: "string",
          description: "Add this app (already in the hub) to the current workspace instead of creating a workspace",
        },
      },
      async run(ctx) {
        const { args } = ctx;
        const repo = args.repo as string | undefined;

        // Creating runs as `workspace new` does, in its own runtime command.
        if (repo === undefined && args.name) {
          process.stderr.write(WORKSPACE_ADD_DEPRECATED);
          return createWorkspace.run!(ctx as never);
        }

        await runCommand(workspaceAddEffect({ ...args, repo }, deps.cwd), {
          name: "workspace add",
          backends: { git, fs, discovery: deps.discovery },
        });
      },
    })
  );
}
