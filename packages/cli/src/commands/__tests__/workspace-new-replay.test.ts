import { expect, test } from "bun:test";
import { existsSync } from "fs";
import { mkdir } from "fs/promises";
import { basename, join } from "path";
import { readNewFixtures, scenarioKey } from "../../../../../verification/new-protocol.ts";
import type { GitBackend } from "../../adapters/git-backend.ts";
import { readWorkspaceMeta } from "../../core/workspace-meta.ts";
import { runJade } from "../../runtime/runtime.ts";
import { createTempDir, withCapturedConsole } from "../../test/helpers.ts";
import { createMockGitBackend } from "../../test/mock-git-backend.ts";
import { workspaceNewEffect } from "../workspace/new.ts";

test("workspace new preserves a registered worktree when the only add fails after creation", async () => {
  const temp = await createTempDir();
  try {
    const hub = temp.path;
    const bare = join(hub, ".bare", "alpha");
    const tree = join(hub, "workspace", "feat", "alpha");
    await mkdir(bare, { recursive: true });
    await mkdir(join(hub, ".bare", "other"));
    const mock = createMockGitBackend();
    const git: GitBackend = {
      ...mock.git,
      async worktreeAdd(...args) {
        await mock.git.worktreeAdd(...args);
        throw new Error("injected failure after add");
      },
    };
    await withCapturedConsole(async () => {
      await expect(runJade(workspaceNewEffect({ hub, name: "feat", apps: "alpha" }), {
        backends: { git },
      })).rejects.toThrow("Could not add any apps");
    });
    expect(mock.getState(bare)?.worktrees.get(tree)).toBe("feat");
    expect(existsSync(tree)).toBe(true);
    expect(await readWorkspaceMeta(join(hub, "workspace", "feat"))).toEqual({ kind: "subset", branches: { alpha: "feat" } });
  } finally {
    await temp.cleanup();
  }
});

const apps = ["alpha", "beta", "gamma"];
const inMask = (mask: number) => apps.filter((_, i) => mask & (1 << i));

for (const row of await readNewFixtures()) {
  const { existingBranch, fault, index } = row;
  test(`workspace new replay: ${scenarioKey(row)}`, async () => {
    const temp = await createTempDir();
    try {
      const hub = temp.path;
      const dir = join(hub, "workspace", "feat");
      const bare = (app: string) => join(hub, ".bare", app);
      const tree = (app: string) => join(dir, app);
      const mock = createMockGitBackend();
      // An unselected fourth repo makes the subset metadata observable.
      for (const app of [...apps, "other"]) {
        await mkdir(bare(app), { recursive: true });
        await Bun.write(join(hub, ".env", app, ".env"), app);
        mock.seedState(bare(app), { branches: new Set(existingBranch ? ["main", "feat"] : ["main"]) });
      }

      const controller = new AbortController();
      const attempts: string[] = [];
      const git: GitBackend = {
        ...mock.git,
        async worktreeAdd(repo, path, branch, options) {
          const inject = attempts.length === index && fault !== "none";
          attempts.push(basename(path));
          if (!inject) return mock.git.worktreeAdd(repo, path, branch, options);
          if (fault.endsWith("-after")) await mock.git.worktreeAdd(repo, path, branch, options);
          if (fault.startsWith("fail-")) throw new Error("injected failure");
          controller.abort();
          return new Promise<string>(() => {});
        },
      };
      const create = (backend: GitBackend, signal?: AbortSignal) =>
        runJade(workspaceNewEffect({ hub, name: "feat", apps: apps.join(","), from: "main" }, undefined, () => {}), {
          backends: { git: backend }, signal,
        });

      async function checkState(createdMask: number, recordedMask: number) {
        const created = inMask(createdMask);
        expect(existsSync(dir)).toBe(created.length > 0);
        expect(existsSync(tree("other"))).toBe(false);
        for (const app of apps) {
          const state = mock.getState(bare(app))!;
          const present = created.includes(app);
          expect(existsSync(tree(app))).toBe(present);
          expect(state.worktrees.get(tree(app))).toBe(present ? "feat" : undefined);
          expect(state.branches.has("feat")).toBe(existingBranch || present);
          expect(state.branches.has("main")).toBe(true);
        }
        const branches = Object.fromEntries(inMask(recordedMask).map((app) => [app, "feat"]));
        expect(await readWorkspaceMeta(dir)).toEqual(recordedMask ? { kind: "subset", branches } : null);
      }

      await withCapturedConsole(async () => {
        const result = create(git, controller.signal);
        if (fault.startsWith("cancel-")) {
          await expect(result).rejects.toMatchObject({ name: "AbortError" });
          expect(attempts).toEqual(apps.slice(0, index + 1));
        } else {
          await result;
          expect(attempts).toEqual(apps);
          for (const app of apps) {
            if (fault === "none" || app !== apps[index]) {
              expect(await Bun.file(join(tree(app), ".env")).text()).toBe(app);
            }
          }
        }
        await checkState(row.createdMask, row.recordedMask);

        let retryCompletes = false;
        if (apps.some((app) => !existsSync(tree(app)))) {
          await create(mock.git);
          await checkState(7, 7);
          retryCompletes = true;
        }
        expect(retryCompletes).toBe(row.retryCompletes);
        const adds = mock.calls.filter((call) => call.method === "worktreeAdd");
        expect(adds.map((call) => call.args[1]).sort()).toEqual(apps.map(tree));
      });
    } finally {
      await temp.cleanup();
    }
  });
}

test("workspace new leaves unregistered files untouched and out of recovery metadata", async () => {
  const temp = await createTempDir();
  try {
    const hub = temp.path;
    const dir = join(hub, "workspace", "feat");
    for (const app of ["alpha", "other"]) await mkdir(join(hub, ".bare", app), { recursive: true });
    const git: GitBackend = {
      ...createMockGitBackend().git,
      async worktreeAdd(_repo, path) {
        await Bun.write(join(path, "draft"), "unfinished");
        throw new Error("injected failure before registration");
      },
    };
    await withCapturedConsole(async () => {
      await expect(runJade(workspaceNewEffect({ hub, name: "feat", apps: "alpha" }), {
        backends: { git },
      })).rejects.toThrow("Could not add any apps");
    });
    expect(await Bun.file(join(dir, "alpha", "draft")).text()).toBe("unfinished");
    expect(await readWorkspaceMeta(dir)).toBeNull();
  } finally {
    await temp.cleanup();
  }
});
