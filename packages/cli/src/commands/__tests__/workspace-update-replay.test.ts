import { $ } from "bun";
import { expect, test } from "bun:test";
import { mkdir } from "fs/promises";
import { basename, join } from "path";
import { readWorkspaceUpdateFixtures, scenarioKey } from "../../../../../verification/workspace-update-protocol.ts";
import { realGitBackend, type GitBackend } from "../../adapters/git-backend.ts";
import { writeConfig } from "../../core/config.ts";
import { runJade } from "../../runtime/runtime.ts";
import { createBareClone, createLocalGitRepo, createTempDir, withCapturedConsole } from "../../test/helpers.ts";
import { createMockGitBackend } from "../../test/mock-git-backend.ts";
import { workspaceUpdateEffect } from "../workspace/update.ts";

const apps = ["alpha", "beta"] as const;
const selected = (mask: number) => apps.filter((_, i) => mask & (1 << i));
const group = "feature";

for (const row of await readWorkspaceUpdateFixtures()) {
  test(`workspace update replay: ${scenarioKey(row)}`, async () => {
    const temp = await createTempDir();
    try {
      const hub = temp.path;
      const bare = (name: string) => join(hub, ".bare", name);
      const tree = (name: string) => join(hub, "workspace", group, name);
      await mkdir(join(hub, "workspace", group), { recursive: true });
      for (const app of apps) {
        await mkdir(bare(app), { recursive: true });
        if (row[app] !== "absent") await mkdir(tree(app));
      }
      await writeConfig(hub, {
        apps: apps.map(name => row[name] === "behind" ? { name, defaultBranch: "release" } : name),
      });
      const mock = createMockGitBackend();
      const calls: string[] = [];
      const state = (path: string) => row[apps.find(name => basename(path) === name)!];
      const git: GitBackend = {
        ...mock.git,
        async hasOrigin(repo) {
          calls.push(`inspect ${repo}`);
          if (state(repo) === "inspect") throw new Error("inspect");
          return state(repo) !== "local";
        },
        async getDefaultBranch(repo) {
          calls.push(`lookup ${repo}`);
          if (state(repo) === "lookup") throw new Error("lookup");
          return "trunk";
        },
        async fetch(repo) {
          calls.push(`fetch ${repo}`);
          if (state(repo) === "offline") throw new Error("offline");
        },
        async mergeBranch(path, branch) {
          calls.push(`merge ${path} ${branch}`);
          const checkout = state(path);
          if (checkout === "current") return "up-to-date";
          if (checkout === "behind" || checkout === "diverged") return "merged";
          throw new Error(checkout);
        },
      };
      const logs = await withCapturedConsole(() =>
        runJade(workspaceUpdateEffect({ hub, group }), { backends: { git } })
      );
      expect(mock.calls).toEqual([]);
      for (const app of apps) {
        const expected = [];
        if (row[app] !== "absent") expected.push(`inspect ${bare(app)}`);
        if (selected(row.lookupMask).includes(app)) expected.push(`lookup ${bare(app)}`);
        if (selected(row.fetchMask).includes(app)) expected.push(`fetch ${bare(app)}`);
        if (selected(row.mergeMask).includes(app)) expected.push(`merge ${tree(app)} ${row[app] === "behind" ? "release" : "trunk"}`);
        expect(calls.filter(call => call.includes(`/${app}`))).toEqual(expected);
      }
      for (const [label, mask] of [
        ["Merged", row.mergedMask],
        ["Already up to date", row.currentMask],
        ["Failed", row.failedMask],
        ["Skipped, not published yet", row.localMask],
      ] as const) {
        const summary = logs.find(line => line.includes(label + ": "));
        expect(summary?.split(label + ": ")[1]?.split(", ").sort() ?? []).toEqual(selected(mask));
      }
      const output = logs.join("\n");
      expect(output.includes("No apps found")).toBe(!calls.length);
      for (const app of selected(row.failedMask)) {
        const stage = row[app] === "inspect" ? "origin inspection"
          : row[app] === "lookup" ? "default branch lookup"
          : row[app] === "offline" ? "fetch" : "merge";
        expect(output).toContain(`${app}: ${stage} failed`);
        expect(output.includes(`resolve manually in ${tree(app)}`)).toBe(stage === "merge");
      }
    } finally {
      await temp.cleanup();
    }
  });
}

const gitText = async (cwd: string, ...args: string[]) => (await $`git ${args}`.cwd(cwd).quiet()).text().trimEnd();

async function seedWorkspace(hub: string, names: string[]) {
  const remote = await createLocalGitRepo(join(hub, "remote"));
  const tree = (name: string) => join(hub, "workspace", group, name);
  const initial = await gitText(remote, "rev-parse", "HEAD");
  for (const name of names) {
    const bare = await createBareClone(remote, join(hub, ".bare", name));
    await gitText(bare, "config", "user.name", "Test");
    await gitText(bare, "config", "user.email", "test@example.com");
    await gitText(bare, "worktree", "add", "-b", group, tree(name));
  }
  await Bun.write(join(remote, "README.md"), "upstream\n");
  await gitText(remote, "commit", "-am", "upstream");
  return { tree, initial, upstream: await gitText(remote, "rev-parse", "HEAD") };
}

test("workspace update leaves conflicts recoverable and dirty edits intact while merging healthy apps", async () => {
  const temp = await createTempDir();
  try {
    const hub = temp.path;
    const { tree, initial, upstream } = await seedWorkspace(hub, ["conflict", "dirty", "healthy", "diverged"]);
    const conflict = tree("conflict");
    const dirty = tree("dirty");
    const diverged = tree("diverged");
    await Bun.write(join(conflict, "README.md"), "local\n");
    await gitText(conflict, "commit", "-am", "local");
    const local = await gitText(conflict, "rev-parse", "HEAD");
    await Bun.write(join(dirty, "README.md"), "staged\n");
    await gitText(dirty, "add", "README.md");
    await Bun.write(join(dirty, "README.md"), "unstaged\n");
    await gitText(diverged, "commit", "--allow-empty", "-m", "local");
    const other = await gitText(diverged, "rev-parse", "HEAD");

    const logs = await withCapturedConsole(() => runJade(workspaceUpdateEffect({ hub, group })));
    expect(logs.join("\n")).toContain("conflict: merge failed — resolve manually");
    expect(await gitText(conflict, "rev-parse", "HEAD")).toBe(local);
    expect(await gitText(conflict, "rev-parse", "MERGE_HEAD")).toBe(upstream);
    expect(await gitText(conflict, "show", ":2:README.md")).toBe("local");
    expect(await gitText(conflict, "show", ":3:README.md")).toBe("upstream");
    expect(await gitText(dirty, "rev-parse", "HEAD")).toBe(initial);
    expect(await gitText(dirty, "show", ":README.md")).toBe("staged");
    expect(await Bun.file(join(dirty, "README.md")).text()).toBe("unstaged\n");
    expect(await gitText(tree("healthy"), "rev-parse", "HEAD")).toBe(upstream);
    expect(await gitText(diverged, "show", "-s", "--format=%P")).toBe(`${other} ${upstream}`);
  } finally {
    await temp.cleanup();
  }
});

test("cancellation during workspace update waits for the started merge and skips the next app", async () => {
  const temp = await createTempDir();
  try {
    const hub = temp.path;
    const { tree, initial, upstream } = await seedWorkspace(hub, [...apps]);
    const controller = new AbortController();
    const started: string[] = [];
    const completed: string[] = [];
    const git: GitBackend = {
      ...realGitBackend,
      async hasOrigin(repo) {
        started.push(basename(repo));
        return realGitBackend.hasOrigin(repo);
      },
      async mergeBranch(path, branch) {
        controller.abort();
        const result = await realGitBackend.mergeBranch(path, branch);
        completed.push(basename(path));
        return result;
      },
    };
    await withCapturedConsole(async () => {
      await expect(runJade(workspaceUpdateEffect({ hub, group }), {
        backends: { git }, signal: controller.signal,
      })).rejects.toMatchObject({ name: "AbortError" });
    });
    expect(started).toHaveLength(1);
    expect(completed).toEqual(started);
    for (const name of apps) {
      expect(await gitText(tree(name), "rev-parse", "HEAD")).toBe(name === started[0] ? upstream : initial);
      expect(await gitText(tree(name), "status", "--porcelain")).toBe("");
    }
  } finally {
    await temp.cleanup();
  }
});
