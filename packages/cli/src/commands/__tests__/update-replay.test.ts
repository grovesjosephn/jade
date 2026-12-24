import { $ } from "bun";
import { expect, test } from "bun:test";
import { mkdir } from "fs/promises";
import { join } from "path";
import { readUpdateFixtures, scenarioKey } from "../../../../../verification/update-protocol.ts";
import type { GitBackend } from "../../adapters/git-backend.ts";
import { runJade } from "../../runtime/runtime.ts";
import { createBareClone, createLocalGitRepo, createTempDir, withCapturedConsole } from "../../test/helpers.ts";
import { createMockGitBackend } from "../../test/mock-git-backend.ts";
import { updateEffect } from "../update.ts";

const apps = ["alpha", "beta"] as const;
const selected = (mask: number) => apps.filter((_, i) => mask & (1 << i));

for (const row of await readUpdateFixtures()) {
  test(`update replay: ${scenarioKey(row)}`, async () => {
    const temp = await createTempDir();
    try {
      const hub = temp.path;
      const bare = (name: string) => join(hub, ".bare", name);
      const tree = (name: string) => join(hub, "main", name);
      await mkdir(join(hub, "main"));
      for (const app of apps) {
        await mkdir(bare(app), { recursive: true });
        if (row[app] !== "absent") await mkdir(tree(app));
      }
      const probes: string[] = [];
      const pulls: string[] = [];
      const advanced: string[] = [];
      const mock = createMockGitBackend();
      const git: GitBackend = {
        ...mock.git,
        async hasOrigin(repo) {
          probes.push(repo);
          const app = apps.find(name => bare(name) === repo)!;
          if (row[app] === "inspect") throw new Error("inspect");
          return row[app] !== "local";
        },
        async pullFF(path) {
          pulls.push(path);
          const app = apps.find(name => tree(name) === path)!;
          if (row[app] === "behind") advanced.push(app);
          else if (row[app] !== "current") throw new Error(row[app]);
        },
      };
      const logs = await withCapturedConsole(() =>
        runJade(updateEffect({ hub, verbose: true }), { backends: { git } })
      );
      expect(mock.calls).toEqual([]);
      expect(probes.sort()).toEqual(apps.filter(app => row[app] !== "absent").map(bare));
      expect(pulls.sort()).toEqual(selected(row.pullMask).map(tree));
      expect(advanced.sort()).toEqual(selected(row.advancedMask));
      for (const [label, mask] of [
        ["Updated", row.updatedMask],
        ["Failed", row.failedMask],
        ["Skipped, not published yet", row.localMask],
      ] as const) {
        const summary = logs.find(line => line.includes(label + ": "));
        expect(summary?.split(label + ": ")[1]?.split(", ").sort() ?? []).toEqual(selected(mask));
      }
      for (const app of selected(row.failedMask)) {
        expect(logs.join("\n")).toContain(`${app}: Error: ${row[app]}`);
      }
    } finally {
      await temp.cleanup();
    }
  });
}

test("update refuses a direct checkout before probing any app", async () => {
  const temp = await createTempDir();
  try {
    const hub = temp.path;
    for (const path of [".bare/alpha", "main/.git", "main/alpha"]) {
      await mkdir(join(hub, path), { recursive: true });
    }
    const { git, calls } = createMockGitBackend();
    await expect(runJade(updateEffect({ hub }), { backends: { git } })).rejects.toThrow("is a Git checkout");
    expect(calls).toEqual([]);
  } finally {
    await temp.cleanup();
  }
});

test("real update preserves conflicting edits and divergent commits while advancing a healthy app", async () => {
  const temp = await createTempDir();
  try {
    const hub = temp.path;
    const remote = await createLocalGitRepo(join(hub, "remote"));
    const branch = (await $`git -C ${remote} branch --show-current`.text()).trim();
    const tree = (name: string) => join(hub, "main", name);
    const head = async (path: string) => (await $`git -C ${path} rev-parse HEAD`.text()).trim();
    const initial = await head(remote);
    for (const name of ["dirty", "diverged", "offline", "healthy"]) {
      const bare = await createBareClone(remote, join(hub, ".bare", name));
      await $`git -C ${bare} worktree add ${tree(name)} ${branch}`.quiet();
    }
    await $`git -C ${tree("offline")} remote set-url origin ${join(hub, "missing")}`.quiet();
    const dirty = join(tree("dirty"), "README.md");
    await Bun.write(dirty, "staged");
    await $`git -C ${tree("dirty")} add README.md`.quiet();
    await Bun.write(dirty, "unstaged");
    await $`git -C ${tree("diverged")} -c user.name=test -c user.email=test@example.com commit --allow-empty -m local`.quiet();
    const local = await head(tree("diverged"));
    await Bun.write(join(remote, "README.md"), "upstream");
    await $`git -C ${remote} commit -am upstream`.quiet();

    const logs = await withCapturedConsole(() => runJade(updateEffect({ hub })));
    expect(logs.join("\n")).toContain("1 updated, 3 failed");
    expect(await head(tree("dirty"))).toBe(initial);
    expect(await Bun.file(dirty).text()).toBe("unstaged");
    expect(await $`git -C ${tree("dirty")} show :README.md`.text()).toBe("staged");
    expect(await head(tree("diverged"))).toBe(local);
    expect(await head(tree("offline"))).toBe(initial);
    expect(await head(tree("healthy"))).toBe(await head(remote));
  } finally {
    await temp.cleanup();
  }
});
