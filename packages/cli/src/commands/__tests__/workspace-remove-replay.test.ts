import { expect, spyOn, test } from "bun:test";
import { existsSync } from "fs";
import { mkdir } from "fs/promises";
import { basename, join } from "path";
import { readRemoveFixtures } from "../../../../../verification/remove-protocol.ts";
import { realFileSystemBackend } from "../../adapters/fs-backend.ts";
import type { GitBackend } from "../../adapters/git/backend.ts";
import { log } from "../../adapters/ui.ts";
import { runJade } from "../../runtime/runtime.ts";
import { createTempDir, withCapturedConsole } from "../../test/helpers.ts";
import { createMockGitBackend } from "../../test/mock-git-backend.ts";
import { workspaceRemoveEffect } from "../workspace/remove.ts";

const apps = ["alpha", "beta", "gamma"];

for (const row of await readRemoveFixtures()) {
  const { dirty, fault, index } = row;
  test(`workspace remove replay: ${dirty ? "dirty" : "clean"} ${fault} at ${index}`, async () => {
    const temp = await createTempDir();
    const warn = spyOn(log, "warn").mockImplementation(() => {});
    try {
      const hub = temp.path;
      const dir = join(hub, "workspace", "feat");
      const bare = (app: string) => join(hub, ".bare", app);
      const tree = (app: string) => join(dir, app);
      const mock = createMockGitBackend();
      for (const app of apps) {
        for (const path of [bare(app), tree(app), join(hub, "main", app)]) await mkdir(path, { recursive: true });
        mock.seedState(bare(app), {
          branches: new Set(["main", "feat"]),
          worktrees: new Map([[tree(app), "feat"]]),
        });
      }
      const draft = join(tree("gamma"), "draft");
      if (dirty) {
        await Bun.write(draft, "unfinished");
        mock.getState(bare("gamma"))!.statuses.set(tree("gamma"), { staged: 0, unstaged: 0, untracked: 1 });
      }

      // Fix enumeration order across filesystems so index identifies the same app.
      const fs = {
        ...realFileSystemBackend,
        async listDirectories(path: string) {
          return (await realFileSystemBackend.listDirectories(path)).sort();
        },
      };
      const controller = new AbortController();
      const attempts: string[] = [];
      const git: GitBackend = {
        ...mock.git,
        async worktreeRemove(repo, path, options) {
          const inject = attempts.length === index && fault !== "none";
          attempts.push(basename(path));
          if (!inject || fault.endsWith("-after")) await mock.git.worktreeRemove(repo, path, options);
          if (!inject) return;
          if (fault.startsWith("fail-")) throw new Error("injected failure");
          controller.abort();
          return new Promise<void>(() => {});
        },
      };
      const remove = (backend: GitBackend, signal?: AbortSignal) =>
        runJade(workspaceRemoveEffect({ hub, name: "feat", deleteBranches: true }), {
          backends: { git: backend, fs }, signal,
        });

      await withCapturedConsole(async () => {
        const result = remove(git, controller.signal);
        if (dirty) {
          await expect(result).rejects.toThrow("gamma: 1 untracked");
          expect(await Bun.file(draft).text()).toBe("unfinished");
        } else if (fault === "none") {
          await result;
        } else {
          let report: string;
          if (fault.startsWith("cancel-")) {
            await expect(result).rejects.toMatchObject({ name: "AbortError" });
            report = warn.mock.calls.flat().join("\n");
            expect(report).toContain(`Interrupted while removing the ${apps[index]} worktree`);
          } else {
            const error = await result.catch((error: Error) => error);
            if (!error) throw new Error("expected removal failure");
            report = error.message;
            expect(report).toContain(`Could not remove the ${apps[index]} worktree: injected failure`);
          }
          expect(report.match(/Already removed: (.*)/)?.[1] ?? "").toBe(apps.slice(0, row.removed).join(", "));
          expect(report).toContain("deleted no branches");
        }
        expect(attempts).toEqual(dirty ? [] : fault === "none" ? apps : apps.slice(0, index + 1));
        expect(apps.filter((app) => !existsSync(tree(app)))).toEqual(apps.slice(0, row.removed));
        expect(existsSync(dir)).toBe(dirty || fault !== "none");
        const deletions = () => mock.calls.filter((call) => call.method === "deleteBranch").map((call) => call.args);
        const expected = apps.map((app) => [join(hub, "main", app), "feat", false]);
        expect(deletions()).toEqual(row.branchesPreserved ? [] : expected);
        for (const app of apps) {
          const branches = mock.getState(bare(app))!.branches;
          expect(branches.has("feat")).toBe(row.branchesPreserved);
          expect(branches.has("main")).toBe(true);
        }

        let retryCompletes = false;
        if (existsSync(dir)) {
          const retry = remove(mock.git);
          if (dirty) {
            await expect(retry).rejects.toThrow("gamma: 1 untracked");
            expect(await Bun.file(draft).text()).toBe("unfinished");
            expect(deletions()).toEqual([]);
          } else {
            await retry;
            expect(deletions()).toEqual(expected);
            retryCompletes = !existsSync(dir);
          }
        }
        expect(retryCompletes).toBe(row.retryCompletes);
        const removed = mock.calls.filter((call) => call.method === "worktreeRemove");
        expect(removed.map((call) => call.args)).toEqual(dirty ? [] : apps.map((app) => [bare(app), tree(app), { force: false }]));
      });
    } finally {
      warn.mockRestore();
      await temp.cleanup();
    }
  });
}
