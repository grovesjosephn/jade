import { expect, test } from "bun:test";
import { $ } from "bun";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { createBareClone, createLocalGitRepo, createTempDir } from "../../test/helpers.ts";
import { resolveContext } from "../context.ts";
import { listWorktreeDirs } from "../hub-scan.ts";
import { resolveNavigation } from "../navigation-hub.ts";
import { resolveWorkspace } from "../workspace.ts";

test("direct Git checkouts are excluded from hub workspaces but registered worktrees remain navigable", async () => {
  const temp = await createTempDir();
  const hub = temp.path;
  try {
    const clone = await createLocalGitRepo(join(hub, "workspace", "clone"));
    const bare = await createBareClone(clone, join(hub, ".bare", "api"));
    const direct = join(hub, "workspace", "alchemy-spike");
    await $`git --git-dir=${bare} worktree add -b spike ${direct}`.quiet();
    // Even an app-named source directory doesn't make this a workspace.
    const cwd = join(direct, "api");
    await mkdir(cwd);
    await mkdir(join(hub, "workspace", "empty"));

    expect(await listWorktreeDirs(hub)).toEqual(["empty"]);
    expect(await resolveContext(cwd)).toEqual({ stage: "hub", hub, workspace: null });
    expect(await resolveWorkspace(hub, "alchemy-spike")).toMatchObject({ exists: false, apps: [] });
    const targets = await (await resolveNavigation({}, { cwd }))!.listTargets();
    expect(targets.map((t) => [t.name, t.kind])).toEqual([["empty", "workspace"], ["api@spike", "unmanaged"]]);

    const cli = join(import.meta.dir, "../../../index.ts");
    const summary = await $`bun ${cli} status --json`.cwd(cwd).json();
    expect(summary).toMatchObject({ view: "hub", workspaces: ["empty"] });
    const explicit = await $`bun ${cli} status alchemy-spike --json`.cwd(hub).quiet().nothrow();
    expect(explicit.exitCode).toBe(1);
  } finally {
    await temp.cleanup();
  }
});
