import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "fs";
import { join } from "path";
import type { GitBackend } from "../../adapters/git-backend.ts";
import { readWorkspaceMeta } from "../../core/workspace-meta.ts";
import { runJade } from "../../runtime/runtime.ts";
import { createHubFixture, type HubFixture } from "../../test/hub-fixture.ts";
import { workspaceNewEffect } from "../workspace/new.ts";

/**
 * Ctrl-C during `jade new`: whatever is on disk afterwards must be either
 * recorded (so `jade workspace remove` can clean it up) or untouched, and a
 * worktree git has registered must never be deleted.
 */
describe("jade new, interrupted", () => {
  let fx: HubFixture | undefined;
  afterEach(async () => {
    await fx?.tempDir.cleanup();
    fx = undefined;
  });

  /**
   * The mock git, except the `nth` `worktreeAdd` call (1-based) never returns:
   * `after` makes the worktree first (git finished, its result not yet back),
   * `before` hangs without making anything. `apps` lists the apps in the order
   * worktreeAdd was called for them.
   */
  function hangingGit(git: GitBackend, nth: number, when: "before" | "after") {
    let reached!: () => void;
    const hung = new Promise<void>((r) => (reached = r));
    const apps: string[] = [];
    const wrapped: GitBackend = {
      ...git,
      async worktreeAdd(bare, path, branch, options) {
        apps.push(path.split("/").pop()!);
        if (apps.length !== nth) return git.worktreeAdd(bare, path, branch, options);
        if (when === "after") await git.worktreeAdd(bare, path, branch, options);
        reached();
        return new Promise(() => {});
      },
    };
    return { git: wrapped, hung, apps };
  }

  async function interruptNew(git: GitBackend, hung: Promise<void>) {
    const controller = new AbortController();
    const run = runJade(
      workspaceNewEffect({ name: "feat", all: true, hub: fx!.root }, undefined, () => {}),
      { backends: { git }, signal: controller.signal }
    );
    await hung;
    controller.abort();
    await expect(run).rejects.toMatchObject({ name: "AbortError" });
  }

  test("a worktree made just before the interrupt is kept and recorded, not deleted", async () => {
    fx = await createHubFixture(["alpha", "beta", "gamma"]);
    const { git, hung, apps } = hangingGit(fx.mock.git, 2, "after");

    await interruptNew(git, hung);

    // The second app's worktree exists though its worktreeAdd never returned:
    // it's recorded beside the first, and the third (never started) isn't.
    const dir = join(fx.root, "workspace", "feat");
    const [first, inFlight] = apps as [string, string];
    expect(apps).toHaveLength(2);
    expect(existsSync(join(dir, first))).toBe(true);
    expect(existsSync(join(dir, inFlight))).toBe(true);
    const meta = await readWorkspaceMeta(dir);
    expect(meta).toEqual({ kind: "subset", branches: { [first]: "feat", [inFlight]: "feat" } });
  });

  test("a worktree the interrupt stopped before it existed is left out, the rest recorded", async () => {
    fx = await createHubFixture(["alpha", "beta", "gamma"]);
    const { git, hung, apps } = hangingGit(fx.mock.git, 2, "before");

    await interruptNew(git, hung);

    const dir = join(fx.root, "workspace", "feat");
    const [first, stopped] = apps as [string, string];
    expect(existsSync(join(dir, first))).toBe(true);
    expect(existsSync(join(dir, stopped))).toBe(false);
    const meta = await readWorkspaceMeta(dir);
    expect(Object.keys(meta?.branches ?? {})).toEqual([first]);
  });

  test("interrupted before any worktree: the new, empty directory is removed", async () => {
    fx = await createHubFixture(["alpha"]);
    const { git, hung } = hangingGit(fx.mock.git, 1, "before");

    await interruptNew(git, hung);

    expect(existsSync(join(fx.root, "workspace", "feat"))).toBe(false);
  });
});
