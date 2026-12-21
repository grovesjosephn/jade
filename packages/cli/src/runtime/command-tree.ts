import type { CommandDef } from "citty";

/**
 * Putting citty commands behind the Effect runtime without loading it.
 *
 * This module imports nothing from Effect, so `index.ts` can use it while
 * `jade --version` (and a usage error) never pays for loading the runtime.
 * The runtime itself (runtime.ts) is imported when a wrapped command runs.
 */

const WRAPPED = Symbol.for("jade/runtime-command");

/** Commands whose `run` hands the terminal to a child process */
const PASSTHROUGH = new Set(["exec", "open"]);

/**
 * Mark a command as already going through `runCommand`, so `wrapCommandTree`
 * leaves it alone (no second root span).
 */
export function effectCommand<T extends CommandDef<any>>(cmd: T): T {
  (cmd as Record<symbol, unknown>)[WRAPPED] = true;
  return cmd;
}

type Resolvable<T> = T | Promise<T> | (() => T) | (() => Promise<T>);

/**
 * Put every command in the tree that isn't an Effect program yet behind
 * `runCommand`: a root span and metrics, its child processes traced and killed
 * on Ctrl-C. A lazily loaded subcommand (a function, as citty allows) is
 * wrapped when citty resolves it. A wrapped command's own `process.exit`
 * still ends the process directly (and so skips the OTLP flush).
 */
function wrapCommandTree<T extends CommandDef<any>>(cmd: T, path: string[] = []): T {
  const sub = cmd.subCommands as Record<string, Resolvable<CommandDef<any>>> | undefined;
  if (sub && typeof sub === "object") {
    for (const [name, child] of Object.entries(sub)) {
      const childPath = [...path, name];
      if (typeof child === "function") {
        sub[name] = async () => wrapCommandTree(await (child as () => Promise<CommandDef<any>>)(), childPath);
      } else if (child instanceof Promise) {
        sub[name] = child.then((c) => wrapCommandTree(c, childPath));
      } else {
        wrapCommandTree(child, childPath);
      }
    }
  }
  const run = cmd.run;
  if (!run || (cmd as Record<symbol, unknown>)[WRAPPED] || path.length === 0) return cmd;
  const name = path.join(" ");
  cmd.run = async (ctx) => {
    const { runCommand, fromPromise } = await import("./runtime.ts");
    return runCommand(fromPromise(async () => void (await run(ctx))), {
      name,
      signals: PASSTHROUGH.has(path[0]!) ? "passthrough" : "handle",
    });
  };
  (cmd as Record<symbol, unknown>)[WRAPPED] = true;
  return cmd;
}

type CommandMeta = { name: string; description: string; alias?: string | string[]; hidden?: boolean };

/**
 * A top-level command that citty can list without importing it.
 *
 * citty's top-level usage (`jade`, `jade --help`, an unknown command) and its
 * alias lookup resolve every subcommand to read its `meta`, so plain lazy
 * subcommands would import every command file and the Effect runtime just to
 * print help. This one answers `meta` from the copy given here and loads the
 * real command (wrapped like `wrapCommandTree` does) the first time citty asks
 * for anything else: its args, subcommands or run. `meta` must equal the
 * loaded command's; commands.test.ts checks every entry.
 */
export function lazyCommand(meta: CommandMeta, load: () => Promise<CommandDef<any>>): CommandDef<any> {
  let loaded: CommandDef<any> | undefined;
  let loading: Promise<CommandDef<any>> | undefined;
  const get = () => (loading ??= load().then((cmd) => (loaded = wrapCommandTree(cmd, [meta.name]))));
  const resolve = async <K extends keyof CommandDef<any>>(key: K) => {
    const value = (await get())[key];
    return typeof value === "function" ? await (value as () => unknown)() : await value;
  };
  const stub = {
    get meta() {
      return loaded?.meta ?? meta;
    },
    // citty reads args before anything below, so by then `loaded` is set;
    // resolveSubCommand reads subCommands first, hence its loader.
    args: () => resolve("args").then((args) => args ?? {}),
    get subCommands() {
      return loaded ? loaded.subCommands : () => resolve("subCommands");
    },
    get default() {
      return loaded?.default;
    },
    get plugins() {
      return loaded?.plugins;
    },
    get setup() {
      return loaded?.setup;
    },
    get cleanup() {
      return loaded?.cleanup;
    },
    get run() {
      return loaded?.run;
    },
  };
  (stub as Record<symbol, unknown>)[WRAPPED] = true;
  return stub as unknown as CommandDef<any>;
}
