import * as Effect from "effect/Effect";
import { CommandFailed, HubNotFound } from "../runtime/errors.ts";
import { CurrentDirectory, core } from "../runtime/services.ts";
import { resolveHub } from "./hub.ts";
import { currentHubWorkspace, findUnmanagedCheckout, insideUnmanaged, listWorktreeDirs } from "./hub-scan.ts";

/** `resolveHub` for a command that only works in a hub: the hub, or the usual refusal */
export const requireHub = Effect.fn("jade.requireHub")(function* (
  args: { hub?: unknown; workspace?: unknown },
  cwd?: string
) {
  const hub = yield* core("resolveHub", (b) => resolveHub(args, b.fs, cwd));
  if (!hub) return yield* new HubNotFound({ message: `Not in a jade hub. Run 'jade init' first.` });
  return hub;
});

/**
 * The workspace a command acts on: the one named, else the current one, else
 * `main`. Refuses a name that isn't a workspace. Refuses to fall back to
 * `main` from inside a checkout jade didn't make, since the command would
 * then act somewhere other than where the person is.
 */
export const requireWorkspace = Effect.fn("jade.requireWorkspace")(function* (
  hub: string,
  explicit: string | undefined,
  /** How to name a workspace on this command, for the refusal */
  hint: string
) {
  const cwd = yield* CurrentDirectory;
  let name = explicit || (yield* core("currentHubWorkspace", (b) => currentHubWorkspace(hub, cwd, b.fs)));
  if (!name) {
    const checkout = yield* core("findUnmanagedCheckout", (b) => findUnmanagedCheckout(hub, cwd, b.fs));
    if (checkout) return yield* new CommandFailed({ message: insideUnmanaged(checkout, hint) });
    name = "main";
  }
  const workspaces = yield* core("listWorktreeDirs", (b) => listWorktreeDirs(hub, b.fs));
  if (!workspaces.includes(name)) {
    return yield* new CommandFailed({ message: `Workspace '${name}' not found. See 'jade workspace list'.` });
  }
  return name;
});
