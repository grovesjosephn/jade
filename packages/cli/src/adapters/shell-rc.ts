import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { dirname } from "path";
import { RC_MARKER_BEGIN } from "../core/shell-integration.ts";

/**
 * Append `block` to the rc file at `rcPath` unless a jade block is already
 * there. The file (and its folder) is created when missing. Only ever appends,
 * so nothing the user wrote is touched. Returns what happened.
 */
export function appendRcBlock(rcPath: string, block: string): "added" | "present" {
  const existing = existsSync(rcPath) ? readFileSync(rcPath, "utf8") : "";
  if (existing.includes(RC_MARKER_BEGIN) || existing.includes("jade shell init")) return "present";

  mkdirSync(dirname(rcPath), { recursive: true });
  const separator = existing === "" || existing.endsWith("\n\n") ? "" : existing.endsWith("\n") ? "\n" : "\n\n";
  writeFileSync(rcPath, `${existing}${separator}${block}\n`);
  return "added";
}
