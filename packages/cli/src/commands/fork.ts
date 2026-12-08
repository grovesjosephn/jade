import { defineCommand } from "citty";
import { multiselect, isCancel } from "@clack/prompts";
import { intro, outro, cancel, fail, log, spinner, canPrompt } from "../adapters/ui.ts";
import { type GitBackend, realGitBackend } from "../adapters/git-backend.ts";
import { type FileSystemBackend, realFileSystemBackend } from "../adapters/fs-backend.ts";
import { type GitDiscoveryBackend, realGitDiscoveryBackend } from "../adapters/git-discovery.ts";
import { type MoveWorkBackend, realMoveWorkBackend } from "../adapters/git-move-work.ts";
import { requestCd as defaultRequestCd } from "../adapters/shell-cd.ts";
import { resolveLocation } from "../core/context.ts";
import { hubArgs } from "../core/hub.ts";
import { isUsableName } from "../core/layout.ts";
import {
  type ForkedApp,
  type ForkPlan,
  chooseForkApps,
  forkLanding,
  forkWorkspace,
  planHubFork,
  planStandaloneFork,
} from "../core/workspace-fork.ts";

export type SelectReposFn = (repos: string[]) => Promise<string[] | symbol>;

const defaultSelectRepos: SelectReposFn = (repos) => {
  if (!canPrompt()) {
    log.error(`No terminal to pick repos in; pass -a for every repo, or --apps ${repos.slice(0, 2).join(",") || "app1,app2"}`);
    return Promise.resolve([]);
  }
  return multiselect({
    message: "Select repos to fork",
    options: repos.map((r) => ({ value: r, label: r })),
    required: true,
  }) as Promise<string[] | symbol>;
};

export interface ForkDeps {
  git?: GitBackend;
  fs?: FileSystemBackend;
  discovery?: GitDiscoveryBackend;
  mover?: MoveWorkBackend;
  selectRepos?: SelectReposFn;
  /** Where the command runs; process.cwd() at run time by default */
  cwd?: string;
  /** Asks the shell wrapper to cd into the new workspace (adapters/shell-cd.ts) */
  requestCd?: (path: string) => unknown;
}

function describe(app: ForkedApp): string {
  const from = app.fromBranch ? `'${app.fromBranch}'` : `detached ${app.head.slice(0, 7)}`;
  const base = `${app.name}: branch '${app.branch}' from ${from}`;
  switch (app.work.kind) {
    case "clean":
      return base;
    case "moved":
      return `${base}, uncommitted work moved`;
    default:
      return `${base}, uncommitted work NOT moved`;
  }
}

export function makeForkCommand(deps: ForkDeps = {}) {
  const git = deps.git ?? realGitBackend;
  const fs = deps.fs ?? realFileSystemBackend;
  const discovery = deps.discovery ?? realGitDiscoveryBackend;
  const mover = deps.mover ?? realMoveWorkBackend;
  const selectRepos = deps.selectRepos ?? defaultSelectRepos;
  const requestCd = deps.requestCd ?? defaultRequestCd;

  return defineCommand({
    meta: {
      name: "fork",
      description: "Create a workspace from the current branches, and move the uncommitted work into it",
    },
    args: {
      name: {
        type: "positional",
        description: "Workspace name (also the new branch name)",
        required: true,
      },
      all: {
        type: "boolean",
        alias: "a",
        description: "Fork every app without prompting (from a hub's main/, or a folder of clones before the hub)",
        default: false,
      },
      apps: {
        type: "string",
        description: "Comma-separated apps to fork (default: every app of the current workspace, the current clone, or a prompt in main/)",
      },
      ...hubArgs,
    },
    async run({ args }) {
      const name = args.name as string;
      if (!isUsableName(name)) {
        cancel(`'${name}' isn't a usable workspace name (letters, digits, '.', '_' and '-', not starting with one of the last three)`);
        process.exit(1);
      }
      const cwd = await discovery.canonical(deps.cwd ?? process.cwd());
      const apps = args.apps as string | undefined;

      const location = await resolveLocation(args, { fs, git: discovery, cwd });
      let plan: ForkPlan;
      if (location.stage === "none") {
        cancel(
          `Not in a jade hub, a git clone, or a folder of clones.\n` +
            `  Run 'jade fork <name>' inside the clone or workspace whose work you want to carry.`
        );
        process.exit(1);
      } else if (location.stage === "hub") {
        // cwd is canonical, so the hub must be too (a --hub path through a symlink, say /tmp on macOS)
        const hub = await discovery.canonical(location.hub);
        let planned = await planHubFork(hub, cwd, name, { apps, all: args.all as boolean }, fs);
        if (planned.ok === "ask") {
          const picked = await selectRepos(planned.apps);
          if (isCancel(picked) || !Array.isArray(picked) || picked.length === 0) {
            cancel(`No apps selected. Aborting.`);
            process.exit(1);
          }
          planned = await planHubFork(hub, cwd, name, { apps: picked.join(",") }, fs);
        }
        if (planned.ok !== true) {
          if (planned.ok === "ask") throw new Error("unreachable: --apps never asks");
          cancel(planned.reason);
          process.exit(1);
        }
        plan = planned.plan;
      } else {
        const choice = await chooseForkApps(location, cwd, { apps, all: args.all as boolean }, discovery);
        if (choice.kind === "error") {
          cancel(choice.message);
          process.exit(1);
        }
        let chosen = choice.apps;
        if (choice.kind === "ask") {
          const picked = await selectRepos(choice.apps.map((a) => a.name));
          if (isCancel(picked) || !Array.isArray(picked) || picked.length === 0) {
            cancel(`No repos selected. Aborting.`);
            process.exit(1);
          }
          chosen = choice.apps.filter((a) => picked.includes(a.name));
        }
        const planned = await planStandaloneFork(name, chosen, fs);
        if (!planned.ok) {
          cancel(planned.reason);
          process.exit(1);
        }
        plan = planned.plan;
      }

      intro(`Forking into '${name}'`);
      const s = spinner();
      s.start(`Setting up ${plan.apps.map((a) => a.name).join(", ")}`);
      const result = await forkWorkspace(plan, git, mover, fs, (app) => s.message(`Forked ${app.name}`));
      if (!result.ok) {
        s.stop(`Nothing forked`);
        if (result.diagnostics) {
          fail(result.diagnostics, `Nothing was changed.`);
          process.exit(1);
        }
        cancel(
          `${result.reason}\n  ` +
            (result.undone
              ? `Nothing was changed.`
              : `Your work wasn't touched, but part of ${plan.path} couldn't be removed again; look it over.`)
        );
        process.exit(1);
      }
      s.stop(`Workspace made`);

      log.success(`Created ${result.path}:\n${result.apps.map((a) => `  ${describe(a)}`).join("\n")}`);
      const envCopied = result.apps.filter((a) => a.envCopied).map((a) => a.name);
      if (envCopied.length > 0) log.success(`Copied .env for: ${envCopied.join(", ")}`);

      for (const app of result.apps) {
        const w = app.work;
        if (w.kind === "moved" && w.leftovers.length > 0) {
          log.warn(`${app.name}: left in ${app.source} (git doesn't stash these): ${w.leftovers.join(", ")}`);
        } else if (w.kind === "restored") {
          log.warn(`${app.name}: couldn't apply the uncommitted work in the fork, so it's back in ${app.source}.\n  ${w.error}`);
        } else if (w.kind === "stashed") {
          log.error(
            `${app.name}: couldn't apply the uncommitted work in the fork or put it back.\n` +
              `  It's safe in the stash list: git -C ${app.source} stash apply --index ${w.stash}\n  ${w.error}`
          );
        } else if (w.kind === "not-moved") {
          log.warn(`${app.name}: git wouldn't stash the uncommitted work, so it stays in ${app.source}.\n  ${w.error}`);
        }
      }
      const moved = result.apps.filter((a) => a.work.kind === "moved");
      if (moved.length > 0) {
        log.info(
          `The source${moved.length > 1 ? "s stay on their branches" : " stays on its branch"}, now without the uncommitted work. Ignored files (like .env) stay too.`
        );
      }

      if (result.apps.some((a) => a.work.kind === "stashed")) {
        // Some work is in neither checkout: stay put, so the stash command above runs from here.
        cancel(`Workspace '${name}' made at ${result.path}, but some uncommitted work is only in the stash list (above).`);
        process.exit(1);
      }
      outro(`Workspace '${name}' ready at ${result.path}`);
      const landing = forkLanding(result, cwd);
      requestCd((await fs.pathExists(landing)) ? landing : result.path);
    },
  });
}

export default makeForkCommand();
