import { defineCommand } from "citty";
import * as Effect from "effect/Effect";
import { CommandFailed } from "../runtime/errors.ts";
import { attempt, attemptOrDie, orDieWithCause } from "../runtime/instrument.ts";
import { effectCommand, runCommand } from "../runtime/runtime.ts";
import { Files, Git, GitDiscovery } from "../runtime/services.ts";
import { multiselect, isCancel } from "@clack/prompts";
import { intro, outro, log, spinner, canPrompt } from "../adapters/ui.ts";
import type { GitBackend } from "../adapters/git-backend.ts";
import type { FileSystemBackend } from "../adapters/fs-backend.ts";
import type { GitDiscoveryBackend } from "../adapters/git-discovery.ts";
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

/**
 * `jade fork` as an Effect. Once the plan is made, moving the uncommitted work
 * is uninterruptible: Ctrl-C still reaches git, and the fork then rolls back or
 * says where the work is before jade stops.
 */
export const forkEffect = Effect.fn("jade.fork")(function* (
  args: { name: string; all?: boolean; apps?: string; hub?: unknown; workspace?: unknown },
  deps: Pick<ForkDeps, "mover" | "selectRepos" | "cwd" | "requestCd"> = {}
) {
  const mover = deps.mover ?? realMoveWorkBackend;
  const selectRepos = deps.selectRepos ?? defaultSelectRepos;
  const requestCd = deps.requestCd ?? defaultRequestCd;
  const refuse = (message: string) => new CommandFailed({ message });

  const name = args.name;
  if (!isUsableName(name)) {
    return yield* refuse(
      `'${name}' isn't a usable workspace name (letters, digits, '.', '_' and '-', not starting with one of the last three)`
    );
  }
  const files = yield* Files;
  const git = yield* Git;
  const fs = files.backend;
  const discovery = (yield* GitDiscovery).backend;
  const cwd = yield* attemptOrDie("canonical", () => discovery.canonical(deps.cwd ?? process.cwd()));
  const apps = args.apps;

  const location = yield* attemptOrDie("resolveLocation", () => resolveLocation(args, { fs, git: discovery, cwd }));
  let plan: ForkPlan;
  if (location.stage === "none") {
    return yield* refuse(
      `Not in a jade hub, a git clone, or a folder of clones.\n` +
        `  Run 'jade fork <name>' inside the clone or workspace whose work you want to carry.`
    );
  } else if (location.stage === "hub") {
    // cwd is canonical, so the hub must be too (a --hub path through a symlink, say /tmp on macOS)
    const hub = yield* attemptOrDie("canonical", () => discovery.canonical(location.hub));
    let planned = yield* attemptOrDie("planHubFork", () =>
      planHubFork(hub, cwd, name, { apps, all: Boolean(args.all) }, fs)
    );
    if (planned.ok === "ask") {
      const candidates = planned.apps;
      const picked = yield* attemptOrDie("selectRepos", () => selectRepos(candidates));
      if (isCancel(picked) || !Array.isArray(picked) || picked.length === 0) {
        return yield* refuse(`No apps selected. Aborting.`);
      }
      const chosenApps = picked.join(",");
      planned = yield* attemptOrDie("planHubFork", () => planHubFork(hub, cwd, name, { apps: chosenApps }, fs));
    }
    if (planned.ok !== true) {
      if (planned.ok === "ask") throw new Error("unreachable: --apps never asks");
      return yield* refuse(planned.reason);
    }
    plan = planned.plan;
  } else {
    const choice = yield* attemptOrDie("chooseForkApps", () =>
      chooseForkApps(location, cwd, { apps, all: Boolean(args.all) }, discovery)
    );
    if (choice.kind === "error") {
      return yield* refuse(choice.message);
    }
    let chosen = choice.apps;
    if (choice.kind === "ask") {
      const names = choice.apps.map((a) => a.name);
      const picked = yield* attemptOrDie("selectRepos", () => selectRepos(names));
      if (isCancel(picked) || !Array.isArray(picked) || picked.length === 0) {
        return yield* refuse(`No repos selected. Aborting.`);
      }
      chosen = choice.apps.filter((a) => picked.includes(a.name));
    }
    const planned = yield* attemptOrDie("planStandaloneFork", () => planStandaloneFork(name, chosen, fs));
    if (!planned.ok) {
      return yield* refuse(planned.reason);
    }
    plan = planned.plan;
  }

  yield* Effect.uninterruptible(
    Effect.gen(function* () {
      intro(`Forking into '${name}'`);
      const s = spinner();
      s.start(`Setting up ${plan.apps.map((a) => a.name).join(", ")}`);
      const result = yield* attemptOrDie("forkWorkspace", () =>
        forkWorkspace(plan, git.backend, mover, fs, (app) => s.message(`Forked ${app.name}`))
      );
      if (!result.ok) {
        s.stop(`Nothing forked`);
        if (result.diagnostics) {
          return yield* new CommandFailed({
            message: result.reason,
            diagnostics: result.diagnostics,
            footer: `Nothing was changed.`,
          });
        }
        return yield* refuse(
          `${result.reason}\n  ` +
            (result.undone
              ? `Nothing was changed.`
              : `Your work wasn't touched, but part of ${plan.path} couldn't be removed again; look it over.`)
        );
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
          log.warn(`${app.name}: couldn't confirm whether Git stashed the uncommitted work. Check ${app.source} and run git -C ${app.source} stash list.\n  ${w.error}`);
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
        return yield* refuse(
          `Workspace '${name}' made at ${result.path}, but some uncommitted work is only in the stash list (above).`
        );
      }
      outro(`Workspace '${name}' ready at ${result.path}`);
      const landing = forkLanding(result, cwd);
      requestCd((yield* orDieWithCause(files.pathExists(landing))) ? landing : result.path);
    })
  );
});

export function makeForkCommand(deps: ForkDeps = {}) {
  return effectCommand(
    defineCommand({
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
        await runCommand(
          forkEffect(
            { ...args, name: args.name as string, all: Boolean(args.all), apps: args.apps as string | undefined },
            deps
          ),
          { name: "fork", backends: { git: deps.git, fs: deps.fs, discovery: deps.discovery } }
        );
      },
    })
  );
}

export default makeForkCommand();
