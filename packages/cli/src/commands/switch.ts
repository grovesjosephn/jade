import { defineCommand } from "citty";
import { select, isCancel } from "@clack/prompts";
import { cancel, canPrompt } from "../adapters/ui.ts";
import { type FileSystemBackend, realFileSystemBackend } from "../adapters/fs-backend.ts";
import { type GitBackend, realGitBackend } from "../adapters/git-backend.ts";
import { type WorktreeLister, realWorktreeLister } from "../adapters/git-worktrees.ts";
import { type GitDiscoveryBackend, realGitDiscoveryBackend } from "../adapters/git-discovery.ts";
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

export function makeSwitchCommand(
  git: GitBackend = realGitBackend,
  fs: FileSystemBackend = realFileSystemBackend,
  listWorktrees: WorktreeLister = realWorktreeLister,
  state: NavigationState = realNavigationState,
  pick: TargetPicker = clackPicker,
  cwd: string = process.cwd(),
  discovery: GitDiscoveryBackend = realGitDiscoveryBackend
) {
  return defineCommand({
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
      // No intro/outro: with the wrapper missing, stdout is the path and nothing else.
      const provider = await resolveNavigation(args, { git, fs, listWorktrees, cwd, discovery });
      if (!provider) {
        cancel(NOWHERE);
        process.exit(1);
      }

      const targets = await provider.listTargets();
      const here = locateTarget(targets, cwd)?.target.name ?? null;

      let spec = typeof args.target === "string" && args.target ? args.target : null;
      if (!spec) {
        if (!canPrompt()) {
          cancel(
            `No target given and no terminal to ask in. Targets: ${targets.map((t) => t.name).join(", ") || "none"}. ` +
              `Run 'jade switch <target>'.`
          );
          process.exit(1);
        }
        if (targets.length === 0) {
          cancel("There is nothing to switch to.");
          process.exit(1);
        }
        spec = await pick(targets, here);
        if (!spec) process.exit(0);
      }

      const resolved = resolveTarget(targets, spec, state.getPrevious(provider.scope));
      if (!resolved.ok) {
        cancel(resolved.error);
        process.exit(1);
      }

      // Remember where we came from, so `jade switch -` can come back. Moving
      // within the same target (say, to one of its apps) leaves it unchanged.
      if (here && here !== resolved.target.name) state.setPrevious(provider.scope, here);

      requestCd(resolved.path);
    },
  });
}

export default makeSwitchCommand();
