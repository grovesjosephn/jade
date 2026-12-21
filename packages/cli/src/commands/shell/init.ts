import { defineCommand } from "citty";
import * as Effect from "effect/Effect";
import { CommandFailed } from "../../runtime/errors.ts";
import { effectCommand, runCommand } from "../../runtime/runtime.ts";
import { SHELLS, detectShell, isShell, wrapperScript } from "../../core/shell-integration.ts";

const shellInitEffect = Effect.fn("jade.shell.init")(function* (
  given: string | null,
  env: Record<string, string | undefined> = process.env
) {
  const shell = given ?? detectShell(env.SHELL);
  if (!shell || !isShell(shell)) {
    return yield* new CommandFailed({
      message: given
        ? `Unsupported shell '${given}'. Supported: ${SHELLS.join(", ")}.`
        : `Could not tell your shell from $SHELL. Run 'jade shell init <${SHELLS.join("|")}>'.`,
    });
  }
  // The script alone on stdout: it's meant to be eval'd.
  process.stdout.write(wrapperScript(shell));
});

export function makeShellInitCommand(env: Record<string, string | undefined> = process.env) {
  return effectCommand(
    defineCommand({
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
        await runCommand(shellInitEffect(given, env), { name: "shell init" });
      },
    })
  );
}

export const shellInitCommand = makeShellInitCommand();
