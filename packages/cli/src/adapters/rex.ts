import { join } from "path";
import { runProcess } from "./process.ts";

/**
 * Runs a Rex CLI invocation and returns its stdout (jade always asks for
 * `--json`). Injected so tests can capture commands and feed canned responses
 * without a running Rex server. A nonzero exit throws, as with herdr-tui, so
 * callers can degrade or report the error.
 *
 * Rex puts its CLI in `REX_BIN_DIR` inside every terminal it opens, which isn't
 * always on PATH; `REX_BIN_PATH` overrides both.
 */
export type RexRunner = (args: string[]) => Promise<string>;

function rexBin(): string {
  if (process.env.REX_BIN_PATH) return process.env.REX_BIN_PATH;
  if (process.env.REX_BIN_DIR) return join(process.env.REX_BIN_DIR, "rex");
  return Bun.which("rex") || "rex";
}

export const defaultRunRex: RexRunner = async (args) => {
  const bin = rexBin();
  const result = await runProcess(bin, args);
  if (result.exitCode !== 0) {
    const message = (result.stderr || result.stdout).trim().replace(/^Error:\s*/, "");
    throw new Error(message || `rex ${args.join(" ")} failed (${result.exitCode})`);
  }
  return result.stdout;
};

export interface RexSession {
  sessionId: string;
  /** The first window's id, which `jade open` uses as the root window. */
  rootWindowId: string | null;
}

function parseJson(output: string): any {
  try {
    return JSON.parse(output);
  } catch {
    return null;
  }
}

/**
 * Find a Rex session's id by its label in `rex ls --json`. `jade open` labels
 * each Rex session with its jade workspace name, so the label is the join key.
 * Malformed output yields null rather than throwing.
 */
export function findRexSessionByLabel(lsOutput: string, label: string): string | null {
  const sessions = parseJson(lsOutput)?.sessions ?? [];
  const match = Array.isArray(sessions) ? sessions.find((s: { label?: string }) => s?.label === label) : undefined;
  return typeof match?.session_id === "string" ? match.session_id : null;
}

/** Pull the session id and its first window's id out of `rex new --json`. */
export function parseCreatedRexSession(newOutput: string): RexSession | null {
  const parsed = parseJson(newOutput);
  if (typeof parsed?.session_id !== "string") return null;
  const rootWindowId = parsed.initial_windows?.[0]?.window_id;
  return { sessionId: parsed.session_id, rootWindowId: typeof rootWindowId === "string" ? rootWindowId : null };
}

/**
 * Ids of the Rex apps (Rex.app windows, not CLI connections) in
 * `rex client ls --json`. Entries without `info` are CLI clients.
 */
export function rexAppClientIds(clientLsOutput: string): string[] {
  const clients = parseJson(clientLsOutput)?.clients ?? [];
  if (!Array.isArray(clients)) return [];
  return clients
    .filter((c: { info?: { kind?: string } }) => c?.info?.kind === "app")
    .map((c: { client_id?: unknown }) => c.client_id)
    .filter((id: unknown): id is string => typeof id === "string");
}
