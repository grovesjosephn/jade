import { defineCommand } from "citty";
import * as Effect from "effect/Effect";
import { CommandFailed } from "../../runtime/errors.ts";
import { effectCommand, runCommand } from "../../runtime/runtime.ts";
import { existsSync } from "fs";
import { homedir } from "os";
import { log } from "../../adapters/ui.ts";
import { appendRcBlock } from "../../adapters/shell-rc.ts";
import { SHELLS, detectShell, isShell, rcBlock, rcPathFor, type RcEnv } from "../../core/shell-integration.ts";

export interface ShellInstallDeps {
  env?: Record<string, string | undefined>;
  /** Home folder; the rc file is found from it */
  home?: string;
  /** Overrides where the init line goes, for tests */
  rcPath?: string;
  platform?: string;
}

const shellInstallEffect = Effect.fn("jade.shell.install")(function* (
  given: string | null,
  deps: ShellInstallDeps = {}
) {
  const env = deps.env ?? process.env;
  const shell = given ?? detectShell(env.SHELL);
  if (!shell || !isShell(shell)) {
    return yield* new CommandFailed({
      message: given
        ? `Unsupported shell '${given}'. Supported: ${SHELLS.join(", ")}.`
        : `Could not tell your shell from $SHELL. Run 'jade shell install --shell <${SHELLS.join("|")}>'.`,
    });
  }

  const rcEnv: RcEnv = {
    home: deps.home ?? homedir(),
    zdotdir: env.ZDOTDIR,
    xdgConfigHome: env.XDG_CONFIG_HOME,
    platform: deps.platform ?? process.platform,
    exists: existsSync,
  };
  const rcPath = deps.rcPath ?? rcPathFor(shell, rcEnv);

  let result: "added" | "present";
  try {
    result = appendRcBlock(rcPath, rcBlock(shell));
  } catch (error) {
    return yield* new CommandFailed({
      message: `Could not write ${rcPath}: ${error instanceof Error ? error.message : String(error)}`,
    });
  }

  if (result === "present") {
    log.info(`${rcPath} already sets up jade for ${shell}; nothing changed.`);
  } else {
    log.success(`Added the jade shell integration to ${rcPath}:\n${rcBlock(shell)}`);
    log.info(`Open a new ${shell} (or run 'source ${rcPath}') to use 'jade switch'.`);
  }
});

export function makeShellInstallCommand(deps: ShellInstallDeps = {}) {
  return effectCommand(
    defineCommand({
      meta: {
        name: "install",
        description: "Add the shell integration to your rc file (once; safe to run again)",
      },
      args: {
        shell: {
          type: "string",
          description: `Shell to set up: ${SHELLS.join(", ")} (default: from $SHELL)`,
        },
      },
      async run({ args }) {
        const given = typeof args.shell === "string" && args.shell ? args.shell : null;
        await runCommand(shellInstallEffect(given, deps), { name: "shell install" });
      },
    })
  );
}

export const shellInstallCommand = makeShellInstallCommand();
