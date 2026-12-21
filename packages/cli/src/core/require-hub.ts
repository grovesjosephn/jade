import * as Effect from "effect/Effect";
import { CommandFailed } from "../runtime/errors.ts";
import { attemptOrDie } from "../runtime/instrument.ts";
import { CurrentDirectory, Files } from "../runtime/services.ts";
import { resolveHub } from "./hub.ts";
import { currentHubWorkspace, findUnmanagedCheckout, insideUnmanaged, listWorktreeDirs } from "./layout.ts";

/** `resolveHub` for a command that only works in a hub: the hub, or the usual refusal */
export const requireHub = Effect.fn("jade.requireHub")(function* (
  args: { hub?: unknown; workspace?: unknown },
  cwd?: string
) {
  const files = yield* Files;
  const hub = yield* attemptOrDie("resolveHub", () => resolveHub(args, files.backend, cwd));
  if (!hub) return yield* new CommandFailed({ message: `Not in a jade hub. Run 'jade init' first.` });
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
  const { backend: fs } = yield* Files;
  const cwd = yield* CurrentDirectory;
  let name = explicit || (yield* attemptOrDie("currentHubWorkspace", () => currentHubWorkspace(hub, cwd, fs)));
  if (!name) {
    const checkout = yield* attemptOrDie("findUnmanagedCheckout", () => findUnmanagedCheckout(hub, cwd, fs));
    if (checkout) return yield* new CommandFailed({ message: insideUnmanaged(checkout, hint) });
    name = "main";
  }
  const workspaces = yield* attemptOrDie("listWorktreeDirs", () => listWorktreeDirs(hub, fs));
  if (!workspaces.includes(name)) {
    return yield* new CommandFailed({ message: `Workspace '${name}' not found. See 'jade workspace list'.` });
  }
  return name;
});
