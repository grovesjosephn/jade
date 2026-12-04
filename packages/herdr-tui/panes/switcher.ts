import { spawnSync } from "node:child_process";
import { select, isCancel, intro, outro, cancel, log, text } from "@clack/prompts";
import { resolveContextCwd, jadeBin } from "../lib/context.ts";
import { workspacesOf } from "../lib/jade-json.ts";
import { listOpenWorkspaces, focusWorkspace, type OpenWorkspace } from "../lib/herdr-tui.ts";

// stderr is captured, not shown: jade 0.4 warns there that `--root` is deprecated,
// and that warning shouldn't land in the overlay. It's shown only if jade fails.
function jadeCaptured(args: string[], cwd: string): { stdout: string; stderr: string; status: number } {
  const result = spawnSync(jadeBin(), args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  return { stdout: result.stdout ?? "", stderr: result.stderr ?? "", status: result.status ?? 1 };
}

function jadeInherited(args: string[], cwd: string): number {
  const result = spawnSync(jadeBin(), args, { cwd, stdio: "inherit" });
  return result.status ?? 1;
}

/**
 * Prints an error and waits for a keypress before returning. Panes close as soon
 * as their process exits, so an error printed right before process.exit() can
 * flash by unread — this forces a deliberate dismissal.
 */
async function waitToClose(message: string): Promise<void> {
  log.error(message);
  await text({ message: "Press Enter to close this pane" });
}

// Sort so the most likely quick-switch targets come first: other open
// workspaces, then not-yet-opened workspaces, then the one you're already in.
const RANK = { open: 0, closed: 1, current: 2 } as const;

function classify(name: string, open: Map<string, OpenWorkspace>) {
  const ws = open.get(name);
  if (ws?.focused) return { ws, rank: RANK.current, hint: "current" };
  if (ws) return { ws, rank: RANK.open, hint: "open — switch to it" };
  return { ws: undefined, rank: RANK.closed, hint: "open workspace" };
}

async function main() {
  const cwd = resolveContextCwd();

  intro("Jade switch");

  // `--root` is load-bearing: bare `jade status` is contextual, and our cwd is the
  // focused pane's — normally inside a workspace — so without it we'd get that
  // workspace's detail payload (per-app git calls) instead of the workspace list.
  // `--root` (not 0.4's `--summary`) so an older jade on PATH answers too. The hub
  // view is just a directory scan, which keeps this quick-switch overlay snappy.
  const statusResult = jadeCaptured(["status", "--json", "--root"], cwd);
  // Outside a hub, a newer jade answers too (view "standalone", for a plain clone or a
  // folder of clones) rather than failing; this pane only knows hubs ("hub", or "root"
  // before 0.4), so anything else counts as not being in one.
  const view = (() => {
    try {
      return (JSON.parse(statusResult.stdout) as { view?: unknown })?.view;
    } catch {
      return undefined;
    }
  })();
  if (statusResult.status !== 0 || (view !== undefined && view !== "hub" && view !== "root")) {
    await waitToClose(
      `Not in a jade hub here (${cwd}).\nRun 'jade init', or summon this from inside a jade hub.` +
        (statusResult.stderr.trim() ? `\n\n${statusResult.stderr.trim()}` : "")
    );
    process.exit(1);
  }

  let workspaces: string[];
  try {
    workspaces = workspacesOf<string>(JSON.parse(statusResult.stdout));
  } catch {
    await waitToClose(`Could not parse 'jade status --json --root' output from ${cwd}.`);
    process.exit(1);
  }

  if (workspaces.length === 0) {
    await waitToClose(`No workspaces yet in ${cwd}.\nCreate one with 'jade new <name>'.`);
    process.exit(1);
  }

  // Which workspaces are already open in this herdr-tui session (matched by workspace label).
  const open = listOpenWorkspaces();

  const options = workspaces
    .map((name) => ({ name, ...classify(name, open) }))
    .sort((a, b) => a.rank - b.rank || a.name.localeCompare(b.name))
    .map(({ name, hint }) => ({ value: name, label: name, hint }));

  const choice = await select({ message: "Switch to a workspace", options });

  if (isCancel(choice)) {
    cancel("Cancelled");
    process.exit(0);
  }

  const name = choice as string;
  const ws = open.get(name);

  // Already open: focus it directly through herdr-tui — instant, no jade spin-up.
  // Fall back to a full `jade open` if focusing fails (e.g. a stale id).
  if (ws) {
    if (ws.focused) {
      outro(`Already in '${name}'`);
      process.exit(0);
    }
    outro(`Switching to '${name}'`);
    const status = focusWorkspace(ws.workspaceId);
    if (status === 0) process.exit(0);
    log.warn(`Could not focus '${name}' directly; reopening via jade.`);
  }

  // Not open (or focus failed): open the full workspace as tabs.
  outro(`Opening '${name}'`);
  process.exit(jadeInherited(["open", name], cwd));
}

main();
