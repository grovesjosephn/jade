import { defineCommand } from "citty";
import { intro, outro, cancel, log } from "../../adapters/ui.ts";
import { getCurrentWorkspace, listBareRepos } from "../../core/layout.ts";
import { type GitBackend, realGitBackend } from "../../adapters/git-backend.ts";
import { type FileSystemBackend, realFileSystemBackend } from "../../adapters/fs-backend.ts";
import { resolveHub } from "../../core/hub.ts";
import { addAppToWorkspace, workspaceNewArgs } from "../../core/workspace-apps.ts";
import { type GitDiscoveryBackend, realGitDiscoveryBackend } from "../../adapters/git-discovery.ts";
import { resolveContext } from "../../core/context.ts";
import { addToStandaloneWorkspace, planStandaloneAdd } from "../../core/standalone-add.ts";

/** `--repo <name>` with no hub: a clone beside the current jade workspace's clones */
async function addRepoBeforeHub(
  repo: string,
  cwd: string,
  git: GitBackend,
  fs: FileSystemBackend,
  discovery: GitDiscoveryBackend
): Promise<void> {
  const context = await resolveContext(cwd, { fs, git: discovery });
  if (context.stage === "none" || context.stage === "hub") {
    cancel(`Not in a jade hub or a jade workspace. Run this from inside a workspace.`);
    process.exit(1);
  }
  const plan = await planStandaloneAdd(context, { input: repo, cwd, accept: "name" }, { fs, discovery });
  if (!plan.ok) {
    cancel(plan.reason);
    process.exit(1);
  }
  intro(`Adding ${repo} to workspace '${plan.workspace.name}'`);
  const result = await addToStandaloneWorkspace(plan, { git, fs, discovery });
  if (!result.ok) {
    cancel(`Could not add ${repo} to '${plan.workspace.name}': ${result.reason}`);
    process.exit(1);
  }
  log.success(`Added ${result.app.path} on '${result.app.branch}'`);
  if (result.app.envCopied) log.success(`Copied .env for: ${repo}`);
  outro(`Done`);
}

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
export function makeWorkspaceAddCommand(
  createWorkspace: { run?: (ctx: never) => unknown },
  git: GitBackend = realGitBackend,
  fs: FileSystemBackend = realFileSystemBackend,
  deps: { cwd?: string; discovery?: GitDiscoveryBackend } = {}
) {
  return defineCommand({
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

      if (repo === undefined) {
        if (!args.name) {
          cancel(`Missing workspace name. Use 'jade new <name>', or 'jade workspace add --repo <app>' to add an app here.`);
          process.exit(1);
        }
        process.stderr.write(WORKSPACE_ADD_DEPRECATED);
        return createWorkspace.run!(ctx as never);
      }

      if (args.name) {
        cancel(`--repo adds an app to the current workspace; it doesn't take a workspace name ('${args.name}').`);
        process.exit(1);
      }
      const cwd = deps.cwd ?? process.cwd();
      const hub = await resolveHub(args, fs, cwd);
      if (!hub) {
        const discovery = deps.discovery ?? realGitDiscoveryBackend;
        return addRepoBeforeHub(repo, await discovery.canonical(cwd), git, fs, discovery);
      }
      const bareRepos = await listBareRepos(hub, fs);
      if (!bareRepos.includes(repo)) {
        cancel(
          `App '${repo}' isn't in this hub. ` +
            (bareRepos.length > 0 ? `Available: ${bareRepos.join(", ")}. ` : "") +
            `Register a new one with 'jade add <repo>'.`
        );
        process.exit(1);
      }
      const workspace = getCurrentWorkspace(hub, process.cwd());
      if (!workspace || workspace === "main") {
        cancel(`Run this from inside a workspace (workspace/<name>/), not main/ or the hub root.`);
        process.exit(1);
      }

      intro(`Adding ${repo} to workspace '${workspace}'`);
      let result: Awaited<ReturnType<typeof addAppToWorkspace>>;
      try {
        result = await addAppToWorkspace(hub, workspace, repo, git, fs);
      } catch (error) {
        cancel(`Could not add ${repo} to '${workspace}': ${error}`);
        process.exit(1);
      }
      if (result.status === "present") {
        cancel(`'${repo}' is already in workspace '${workspace}'`);
        process.exit(1);
      }
      log.success(`Added ${repo} to workspace/${workspace}/ on '${result.branch}'`);
      if (result.envCopied) log.success(`Copied .env for: ${repo}`);
      outro(`Done`);
    },
  });
}
