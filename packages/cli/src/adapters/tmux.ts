import { killOnAbort } from "./foreground.ts";
import { exits, runProcess } from "./process.ts";

/**
 * Runs a tmux CLI invocation and returns its exit code plus captured
 * stdout/stderr. Injected so tests can capture commands and feed canned exit
 * codes without a running tmux server. Unlike herdr-tui, tmux communicates
 * success/failure and "already exists" via exit code rather than JSON, so
 * a nonzero exit must not throw — a nonzero `has-session` exit is an expected
 * "session not found" signal, not a real error. Prefers `TMUX_BIN_PATH`
 * (mirroring herdr-tui's `HERDR_BIN_PATH`) and falls back to `tmux` on PATH.
 */
export type TmuxRunner = (args: string[]) => Promise<{ stdout: string; stderr: string; exitCode: number }>;

export const defaultRunTmux: TmuxRunner = async (args) => {
  const bin = process.env.TMUX_BIN_PATH || "tmux";
  // `has-session` answers "no" with 1 (no such session, or no server running).
  return await runProcess(bin, args, { expected: args[0] === "has-session" ? exits(1) : undefined });
};

/** True when a tmux session named `name` already exists. */
export async function tmuxSessionExists(runTmux: TmuxRunner, name: string): Promise<boolean> {
  const { exitCode } = await runTmux(["has-session", "-t", name]);
  return exitCode === 0;
}

/**
 * Hands the terminal over to `tmux attach-session`, resolving with its exit
 * code once the user detaches (or the client otherwise exits). Separate from
 * `TmuxRunner` because it's inherently interactive — it inherits this
 * process's stdio rather than capturing output — so it's only used to launch
 * tmux from a plain (non-multiplexed) terminal, never mocked the same way as
 * the scriptable commands above.
 */
export type TmuxAttacher = (target: string, signal?: AbortSignal) => Promise<number>;

export const defaultAttachTmux: TmuxAttacher = async (target, signal) => {
  const bin = process.env.TMUX_BIN_PATH || "tmux";
  const proc = Bun.spawn([bin, "attach-session", "-t", target], {
    stdio: ["inherit", "inherit", "inherit"],
  });
  // Stopping the client detaches it (the session keeps running) and restores the terminal.
  killOnAbort(proc, signal);
  return await proc.exited;
};
