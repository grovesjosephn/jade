import { defineCommand } from "citty";
import { cancel } from "../../adapters/ui.ts";
import { SHELLS, detectShell, isShell, wrapperScript } from "../../core/shell-integration.ts";

export function makeShellInitCommand(env: Record<string, string | undefined> = process.env) {
  return defineCommand({
    meta: {
      name: "init",
      description: "Print the shell function that lets 'jade switch' change directory (eval it from your rc file)",
    },
    args: {
      shell: {
        type: "positional",
        description: `Shell to print it for: ${SHELLS.join(", ")} (default: from $SHELL)`,
        required: false,
      },
    },
    async run({ args }) {
      const given = typeof args.shell === "string" && args.shell ? args.shell : null;
      const shell = given ?? detectShell(env.SHELL);
      if (!shell || !isShell(shell)) {
        cancel(
          given
            ? `Unsupported shell '${given}'. Supported: ${SHELLS.join(", ")}.`
            : `Could not tell your shell from $SHELL. Run 'jade shell init <${SHELLS.join("|")}>'.`
        );
        process.exit(1);
      }
      // The script alone on stdout: it's meant to be eval'd.
      process.stdout.write(wrapperScript(shell));
    },
  });
}

export const shellInitCommand = makeShellInitCommand();
