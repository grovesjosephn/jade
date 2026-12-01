import { defineCommand } from "citty";
import { existsSync } from "fs";
import { homedir } from "os";
import { cancel, log } from "../../adapters/ui.ts";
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

export function makeShellInstallCommand(deps: ShellInstallDeps = {}) {
  return defineCommand({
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
      const env = deps.env ?? process.env;
      const given = typeof args.shell === "string" && args.shell ? args.shell : null;
      const shell = given ?? detectShell(env.SHELL);
      if (!shell || !isShell(shell)) {
        cancel(
          given
            ? `Unsupported shell '${given}'. Supported: ${SHELLS.join(", ")}.`
            : `Could not tell your shell from $SHELL. Run 'jade shell install --shell <${SHELLS.join("|")}>'.`
        );
        process.exit(1);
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
        cancel(`Could not write ${rcPath}: ${error instanceof Error ? error.message : String(error)}`);
        process.exit(1);
      }

      if (result === "present") {
        log.info(`${rcPath} already sets up jade for ${shell}; nothing changed.`);
      } else {
        log.success(`Added the jade shell integration to ${rcPath}:\n${rcBlock(shell)}`);
        log.info(`Open a new ${shell} (or run 'source ${rcPath}') to use 'jade switch'.`);
      }
    },
  });
}

export const shellInstallCommand = makeShellInstallCommand();
