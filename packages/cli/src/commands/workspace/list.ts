import { defineCommand } from "citty";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { requireHub } from "../../core/require-hub.ts";
import { CommandFailed } from "../../runtime/errors.ts";
import { callResult, mapCallError } from "../../runtime/instrument.ts";
import { effectCommand, runCommand } from "../../runtime/runtime.ts";
import { Files, Git, core } from "../../runtime/services.ts";
import { resolve } from "path";
import { intro, outro, log, setJsonMode } from "../../adapters/ui.ts";
import { getWorkspacePath } from "../../core/layout.ts";
import { listBareRepos, listWorktreeDirs } from "../../core/hub-scan.ts";
import type { GitBackend } from "../../adapters/git/backend.ts";
import type { FileSystemBackend } from "../../adapters/fs-backend.ts";
import { hubArgs } from "../../core/hub.ts";
import { withWork } from "../../runtime/run-context.ts";

const workspaceListEffect = Effect.fn("jade.workspace.list")(function* (args: {
  json?: boolean;
  hub?: unknown;
  workspace?: unknown;
}) {
  const asJson = Boolean(args.json);
  const hub = yield* requireHub(args);
  const git = yield* Git;
  const files = yield* Files;

  yield* Effect.gen(function* () {
    const worktreeDirs = yield* core("listWorktreeDirs", (b) => listWorktreeDirs(hub, b.fs));
    const bareRepos = yield* core("listBareRepos", (b) => listBareRepos(hub, b.fs));

    if (worktreeDirs.length === 0) {
      if (asJson) {
        console.log(JSON.stringify({ workspaces: [], groups: [] }));
      } else {
        outro(`No workspaces found.`);
      }
      return;
    }

    const workspaces: { name: string; apps: { name: string; branch: string }[] }[] = [];

    for (const dirName of worktreeDirs) {
      const lines: string[] = [];
      const apps: { name: string; branch: string }[] = [];
      for (const appName of bareRepos) {
        const appPath = resolve(getWorkspacePath(hub, dirName), appName);
        if (yield* files.pathExists(appPath)) {
          const current = yield* callResult(
            git.currentBranch(appPath).pipe(withWork({ workspace: dirName, app: appName }))
          );
          const branch = Result.isSuccess(current) ? current.success : "";
          lines.push(`${appName.padEnd(30)} (${Result.isSuccess(current) ? branch : "error reading branch"})`);
          apps.push({ name: appName, branch });
        }
      }
      workspaces.push({ name: dirName, apps });

      if (!asJson) {
        if (lines.length > 0) {
          log.message(`${dirName}/\n${lines.map((l) => `  ${l}`).join("\n")}`);
        } else {
          log.message(`${dirName}/ (empty)`);
        }
      }
    }

    if (asJson) {
      // `groups` is the pre-0.4 name, kept so older readers keep working.
      console.log(JSON.stringify({ workspaces, groups: workspaces }));
    } else {
      outro(`Done`);
    }
  }).pipe(
    mapCallError((error) => new CommandFailed({ message: `Failed to list workspaces: ${error}` }))
  );
});

export function makeWorkspaceListCommand(git?: GitBackend, fs?: FileSystemBackend) {
  return effectCommand(
    defineCommand({
      meta: {
        name: "list",
        description: "List all workspaces",
      },
      args: {
        ...hubArgs,
        json: {
          type: "boolean",
          description: "Print machine-readable JSON instead of plain text",
          default: false,
        },
      },
      async run({ args }) {
        const asJson = args.json as boolean;
        setJsonMode(asJson);
        if (!asJson) intro(`Workspaces`);
        await runCommand(workspaceListEffect({ ...args, json: asJson }), {
          name: "workspace list",
          backends: { git, fs },
        });
      },
    })
  );
}

export const listCommand = makeWorkspaceListCommand();
