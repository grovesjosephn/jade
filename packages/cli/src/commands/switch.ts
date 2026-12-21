import { defineCommand } from "citty";
import * as Effect from "effect/Effect";
import { CommandFailed } from "../runtime/errors.ts";
import { attemptOrDie } from "../runtime/instrument.ts";
import { effectCommand, runCommand } from "../runtime/runtime.ts";
import { Files, Git, GitDiscovery, Worktrees } from "../runtime/services.ts";
import { select, isCancel } from "@clack/prompts";
import { canPrompt } from "../adapters/ui.ts";
import type { FileSystemBackend } from "../adapters/fs-backend.ts";
import type { GitBackend } from "../adapters/git-backend.ts";
import type { WorktreeLister } from "../adapters/git-worktrees.ts";
import type { GitDiscoveryBackend } from "../adapters/git-discovery.ts";
import { type NavigationState, realNavigationState } from "../adapters/nav-state.ts";
import { requestCd } from "../adapters/shell-cd.ts";
import { hubArgs } from "../core/hub.ts";
import { type NavigationTarget, locateTarget, resolveTarget } from "../core/navigation.ts";
import { resolveNavigation } from "../core/navigation-hub.ts";

const NOWHERE = "Not in a jade hub, a git clone, or a folder of clones.";

/** Ask which target to go to; null when the person cancels */
export type TargetPicker = (targets: NavigationTarget[], current: string | null) => Promise<string | null>;

const clackPicker: TargetPicker = async (targets, current) => {
  const choice = await select({
    message: "Switch to",
    initialValue: targets.find((t) => t.name !== current)?.name ?? targets[0]?.name,
    options: targets.map((t) => ({
      value: t.name,
      label: t.name,
      hint: [
        t.kind === "default" ? "default" : t.kind === "unmanaged" ? "unmanaged" : "",
        t.name === current ? "here" : "",
        t.apps.some((a) => a.dirty) ? "dirty" : "",
      ]
        .filter(Boolean)
        .join(", "),
    })),
  });
  return isCancel(choice) ? null : String(choice);
};

const switchEffect = Effect.fn("jade.switch")(function* (
  args: { target?: unknown; hub?: unknown; workspace?: unknown },
  cwd: string = process.cwd(),
  state: NavigationState = realNavigationState,
  pick: TargetPicker = clackPicker
) {
  const git = yield* Git;
  const files = yield* Files;
  const worktrees = yield* Worktrees;
  const discovery = yield* GitDiscovery;
  const refuse = (message: string) => new CommandFailed({ message });

  // No intro/outro: with the wrapper missing, stdout is the path and nothing else.
  const provider = yield* attemptOrDie("resolveNavigation", () =>
    resolveNavigation(args, {
      git: git.backend,
      fs: files.backend,
      listWorktrees: worktrees.lister,
      cwd,
      discovery: discovery.backend,
    })
  );
  if (!provider) return yield* refuse(NOWHERE);

  const targets = yield* attemptOrDie("listTargets", () => provider.listTargets());
  const here = locateTarget(targets, cwd)?.target.name ?? null;

  let spec = typeof args.target === "string" && args.target ? args.target : null;
  if (!spec) {
    if (!canPrompt()) {
      return yield* refuse(
        `No target given and no terminal to ask in. Targets: ${targets.map((t) => t.name).join(", ") || "none"}. ` +
          `Run 'jade switch <target>'.`
      );
    }
    if (targets.length === 0) return yield* refuse("There is nothing to switch to.");
    spec = yield* attemptOrDie("pick", () => pick(targets, here));
    // Dismissing the picker isn't an error.
    if (!spec) return yield* new CommandFailed({ message: "", silent: true, exitCode: 0 });
  }

  const resolved = resolveTarget(targets, spec, state.getPrevious(provider.scope));
  if (!resolved.ok) return yield* refuse(resolved.error);

  // Remember where we came from, so `jade switch -` can come back. Moving
  // within the same target (say, to one of its apps) leaves it unchanged.
  if (here && here !== resolved.target.name) state.setPrevious(provider.scope, here);

  requestCd(resolved.path);
});

export function makeSwitchCommand(
  git?: GitBackend,
  fs?: FileSystemBackend,
  listWorktrees?: WorktreeLister,
  state: NavigationState = realNavigationState,
  pick: TargetPicker = clackPicker,
  cwd: string = process.cwd(),
  discovery?: GitDiscoveryBackend
) {
  return effectCommand(
    defineCommand({
      meta: {
        name: "switch",
        description: "Move the shell into a workspace (name, name/app, ^ for main or the home clone, - for the previous one)",
      },
      args: {
        ...hubArgs,
        target: {
          type: "positional",
          description: "Workspace name; name/app for one app; ^ for the default checkout; - for the previous target",
          required: false,
        },
      },
      async run({ args }) {
        await runCommand(switchEffect(args, cwd, state, pick), {
          name: "switch",
          backends: { git, fs, listWorktrees, discovery },
        });
      },
    })
  );
}

export default makeSwitchCommand();
