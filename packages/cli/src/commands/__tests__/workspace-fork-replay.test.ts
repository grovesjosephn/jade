import { $ } from "bun";
import { expect, test } from "bun:test";
import { existsSync } from "fs";
import { mkdir } from "fs/promises";
import { join } from "path";
import { readForkFixtures, scenarioKey } from "../../../../../verification/fork-protocol.ts";
import { realFileSystemBackend } from "../../adapters/fs-backend.ts";
import type { GitBackend } from "../../adapters/git/backend.ts";
import { realMoveWorkBackend, type MoveWorkBackend } from "../../adapters/git/move-work.ts";
import { forkWorkspace, type ForkPlan } from "../../core/workspace-fork.ts";
import { readWorkspaceMeta } from "../../core/workspace-meta.ts";
import { runJade } from "../../runtime/runtime.ts";
import { createTempDir, withCapturedConsole } from "../../test/helpers.ts";
import { createMockGitBackend } from "../../test/mock-git-backend.ts";
import { forkEffect } from "../fork.ts";

const names = ["alpha", "beta"];
const selected = (mask: number, i: number) => Boolean(mask & (1 << i));

for (const row of await readForkFixtures()) {
  test(`fork replay: ${scenarioKey(row)}`, async () => {
    const temp = await createTempDir();
    try {
      const path = join(temp.path, "feat");
      const apps = names.map((name) => {
        const source = join(temp.path, name);
        return { name, source, home: source, repo: source, dest: join(path, name) };
      });
      const plan: ForkPlan = { name: "feat", path, apps, target: { kind: "standalone" } };
      const target = apps[row.index]!;
      const { fault } = row;
      const mock = createMockGitBackend();
      // Each token identifies the repo whose edits it represents, even in the stash.
      const work = new Map<string, string>();
      const stashes = new Map<string, string>();
      for (const [i, app] of apps.entries()) {
        await mkdir(app.source);
        const branches = new Set(["main", app.name]);
        if (app === target && fault === "branch") branches.add("feat");
        mock.seedState(app.repo, { branches, worktrees: new Map([[app.source, "main"]]) });
        if (selected(row.dirtyMask, i)) work.set(app.source, app.name);
      }

      const git: GitBackend = {
        ...mock.git,
        async worktreeAdd(repo, dest, branch, options) {
          if (dest === target.dest && fault === "add") throw new Error("before add");
          const result = await mock.git.worktreeAdd(repo, dest, branch, options);
          if (dest === target.dest && fault === "add-after") throw new Error("after add");
          return result;
        },
        // The shared mock deletes this branch from every repo.
        async deleteBranch(repo, branch) {
          mock.getState(repo)!.branches.delete(branch);
        },
      };
      const mover: MoveWorkBackend = {
        async inspect(checkout) {
          const app = apps.find((a) => checkout === a.source || checkout === a.dest)!;
          if (checkout === target.source && fault === "inspect") throw new Error("inspect");
          return {
            head: checkout === target.source && fault === "empty" ? null
              : checkout === target.dest && fault === "wrong-head" ? "other" : app.name,
            operation: checkout === target.source && fault === "operation" ? "a merge" : null,
            branch: mock.getState(app.repo)!.worktrees.get(checkout)!,
            dirty: work.has(checkout),
          };
        },
        async stashAll(source) {
          if (source === target.source && fault === "stash") throw new Error("stash");
          const edits = work.get(source)!;
          work.delete(source);
          stashes.set(source, edits);
          return edits;
        },
        async applyStash(checkout, stash) {
          if (checkout === target.dest && (fault === "apply" || fault === "restore")) throw new Error("apply");
          if (checkout === target.source && fault === "restore") throw new Error("restore");
          work.set(checkout, stash);
        },
        async dropStash(source, stash) {
          if (source === target.source && fault === "drop") throw new Error("drop");
          return stashes.get(source) === stash && stashes.delete(source);
        },
        async leftovers() { return []; },
      };

      const result = await forkWorkspace(plan, git, mover, realFileSystemBackend);
      expect(result.ok).toBe(row.ok);
      expect(!result.ok && result.undone).toBe(row.undone);
      expect(result.ok ? result.apps.map((a) => a.work.kind) : ["none", "none"]).toEqual(row.work);
      expect(existsSync(path)).toBe(Boolean(row.createdMask));
      const branches = Object.fromEntries(names.filter((_, i) => selected(row.recordedMask, i)).map((n) => [n, "feat"]));
      expect(await readWorkspaceMeta(path)).toEqual(row.recordedMask ? { kind: "standalone", name: "feat", branches } : null);
      for (const [i, app] of apps.entries()) {
        const state = mock.getState(app.repo)!;
        const created = selected(row.createdMask, i);
        expect(existsSync(app.dest)).toBe(created);
        expect(state.worktrees.get(app.dest)).toBe(created ? "feat" : undefined);
        expect(state.worktrees.get(app.source)).toBe("main");
        expect(state.branches.has("feat")).toBe(created || (app === target && fault === "branch"));
        expect(work.get(app.source)).toBe(selected(row.sourceMask, i) ? app.name : undefined);
        expect(work.get(app.dest)).toBe(selected(row.destMask, i) ? app.name : undefined);
        expect(stashes.get(app.source)).toBe(selected(row.stashMask, i) ? app.name : undefined);
      }
    } finally {
      await temp.cleanup();
    }
  });
}

const gitText = async (cwd: string, ...args: string[]) => (await $`git ${args}`.cwd(cwd).quiet()).text().trimEnd();

async function seedClone(dir: string, name: string) {
  await mkdir(dir);
  await gitText(dir, "init", "-q", "-b", "main");
  await gitText(dir, "config", "user.email", "test@example.com");
  await gitText(dir, "config", "user.name", "Test User");
  await Bun.write(join(dir, "tracked"), "base\n");
  await gitText(dir, "add", "tracked");
  await gitText(dir, "commit", "-qm", name);
  await Bun.write(join(dir, "tracked"), "older work\n");
  await gitText(dir, "stash", "push", "-qm", "existing stash");
  await Bun.write(join(dir, "tracked"), `${name} staged\n`);
  await gitText(dir, "add", "tracked");
  await Bun.write(join(dir, "tracked"), `${name} unstaged\n`);
  await Bun.write(join(dir, "untracked"), name);
}

async function checkEdits(dir: string, name: string) {
  expect(await gitText(dir, "show", ":tracked")).toBe(`${name} staged`);
  expect(await Bun.file(join(dir, "tracked")).text()).toBe(`${name} unstaged\n`);
  expect(await Bun.file(join(dir, "untracked")).text()).toBe(name);
  expect(await gitText(dir, "status", "--porcelain")).toBe("MM tracked\n?? untracked");
}

for (const fault of ["cancel", "stash-after", "restore"] as const) {
  test(`fork with real Git preserves edits and existing stashes on ${fault}`, async () => {
    const temp = await createTempDir();
    try {
      const source = join(temp.path, "alpha");
      const other = join(temp.path, "other");
      const dest = join(temp.path, "feat", "alpha");
      await seedClone(source, "alpha");
      await seedClone(other, "other");
      const head = await gitText(source, "rev-parse", "HEAD");
      const previous = await gitText(source, "stash", "list", "--format=%H");
      const controller = new AbortController();
      const mover: MoveWorkBackend = {
        ...realMoveWorkBackend,
        async stashAll(...args) {
          const stash = await realMoveWorkBackend.stashAll(...args);
          if (fault === "cancel") controller.abort();
          if (fault === "stash-after") throw new Error("lost stash response");
          return stash;
        },
        async applyStash(...args) {
          if (fault === "restore") throw new Error("cannot apply in either checkout");
          return realMoveWorkBackend.applyStash(...args);
        },
      };
      const output = await withCapturedConsole(async () => {
        const result = runJade(forkEffect({ name: "feat" }, { cwd: source, mover, requestCd() {} }), {
          signal: controller.signal,
        });
        if (fault === "cancel") await expect(result).rejects.toMatchObject({ name: "AbortError" });
        else if (fault === "restore") await expect(result).rejects.toThrow("only in the stash list");
        else await result;
      });
      expect(await gitText(source, "branch", "--show-current")).toBe("main");
      expect(await gitText(dest, "branch", "--show-current")).toBe("feat");
      for (const dir of [source, dest]) expect(await gitText(dir, "rev-parse", "HEAD")).toBe(head);
      expect(await gitText(source, "status", "--porcelain")).toBe("");
      await checkEdits(other, "other");
      expect(existsSync(join(temp.path, "feat", "other"))).toBe(false);
      if (fault === "cancel") {
        await checkEdits(dest, "alpha");
      } else {
        expect(await gitText(dest, "status", "--porcelain")).toBe("");
        const stash = await gitText(source, "rev-parse", "refs/stash");
        expect(stash).not.toBe(previous);
        expect(output.join("\n")).toContain(fault === "restore" ? `stash apply --index ${stash}` : "stash list");
        await realMoveWorkBackend.applyStash(source, stash);
        await checkEdits(source, "alpha");
        await realMoveWorkBackend.dropStash(source, stash);
      }
      expect(await gitText(source, "stash", "list", "--format=%H")).toBe(previous);
    } finally {
      await temp.cleanup();
    }
  });
}
