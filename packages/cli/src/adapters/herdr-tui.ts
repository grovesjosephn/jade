import { runProcess } from "./process.ts";

/**
 * Runs a herdr-tui CLI invocation and returns its stdout (herdr-tui prints a JSON
 * object per command). Injected so tests can capture commands and feed canned
 * responses without a running multiplexer. The real implementation prefers
 * HERDR_BIN_PATH (set by herdr inside a managed pane) and falls back to `herdr`
 * on PATH. Output is captured (quiet) so herdr-tui's JSON doesn't clutter the pane.
 */
export type HerdrTuiRunner = (args: string[]) => Promise<string>;

export const defaultRunHerdrTui: HerdrTuiRunner = async (args) => {
  const bin = process.env.HERDR_BIN_PATH || "herdr";
  const result = await runProcess(bin, args);
  // A failed herdr-tui call throws, as it did under the Bun shell, so callers can degrade.
  if (result.exitCode !== 0) {
    throw new Error(`${bin} ${args.join(" ")} failed (${result.exitCode}): ${result.stderr.trim()}`);
  }
  return result.stdout;
};

export interface HerdrTuiWorkspace {
  workspaceId: string;
  focused: boolean;
}

/**
 * Find a herdr-tui workspace by its label in `workspace list` JSON. `jade open`
 * labels every herdr-tui workspace with its jade workspace name, so the label is the
 * only join key between the two systems.
 *
 * Defensive by design: malformed or unexpected output yields null rather than
 * throwing, so callers degrade to "not open" instead of failing.
 */
export function findTuiWorkspaceByLabel(listOutput: string, label: string): HerdrTuiWorkspace | null {
  try {
    const parsed = JSON.parse(listOutput);
    const tuiWorkspaces = parsed?.result?.workspaces ?? [];
    const match = tuiWorkspaces.find((w: { label?: string }) => w.label === label);
    const workspaceId = match?.workspace_id;
    if (typeof workspaceId !== "string") return null;
    return { workspaceId, focused: Boolean(match.focused) };
  } catch {
    return null;
  }
}
