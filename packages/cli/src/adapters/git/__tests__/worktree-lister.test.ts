import { describe, test, expect, afterEach } from "bun:test";
import { join } from "path";
import { $ } from "bun";
import { parseWorktreePorcelain, realWorktreeLister } from "../worktree-lister.ts";
import { createTempDir, createLocalGitRepo, createBareClone } from "../../../test/helpers.ts";

const PORCELAIN = [
  "worktree /hub/.bare/api",
  "bare",
  "",
  "worktree /hub/main/api",
  "HEAD 1111111111111111111111111111111111111111",
  "branch refs/heads/main",
  "",
  "worktree /tmp/api-detached",
  "HEAD 2222222222222222222222222222222222222222",
  "detached",
  "",
  "worktree /tmp/api-locked",
  "HEAD 3333333333333333333333333333333333333333",
  "branch refs/heads/feature/x",
  "locked in use",
  "",
  "worktree /tmp/api-gone",
  "HEAD 4444444444444444444444444444444444444444",
  "branch refs/heads/gone",
  "prunable gitdir file points to non-existent location",
  "",
].join("\n");

describe("parseWorktreePorcelain", () => {
  const entries = parseWorktreePorcelain(PORCELAIN);

  test("reads every entry, including the bare one and detached ones", () => {
    expect(entries.map((e) => e.path)).toEqual([
      "/hub/.bare/api",
      "/hub/main/api",
      "/tmp/api-detached",
      "/tmp/api-locked",
      "/tmp/api-gone",
    ]);
  });

  test("marks the bare entry", () => {
    expect(entries[0]).toMatchObject({ bare: true, detached: false });
    expect(entries[0]!.head).toBeUndefined();
    expect(entries[0]!.branch).toBeUndefined();
    expect(entries[1]!.bare).toBe(false);
  });

  test("a branch has refs/heads/ stripped, and keeps slashes", () => {
    expect(entries[1]).toMatchObject({ branch: "main", detached: false });
    expect(entries[3]!.branch).toBe("feature/x");
  });

  test("a detached worktree has a head and no branch", () => {
    expect(entries[2]).toMatchObject({ detached: true, head: "2222222222222222222222222222222222222222" });
    expect(entries[2]!.branch).toBeUndefined();
  });

  test("locked and prunable, with or without a reason", () => {
    expect(entries[3]).toMatchObject({ locked: true, prunable: false });
    expect(entries[4]).toMatchObject({ locked: false, prunable: true });
    expect(parseWorktreePorcelain("worktree /a\nlocked\n\nworktree /b\nprunable\n")).toMatchObject([
      { locked: true },
      { prunable: true },
    ]);
  });

  test("copes with a missing final blank line, empty output, and paths with spaces", () => {
    expect(parseWorktreePorcelain("worktree /my path/x\nHEAD abc\nbranch refs/heads/b")).toEqual([
      { path: "/my path/x", head: "abc", branch: "b", detached: false, bare: false, locked: false, prunable: false },
    ]);
    expect(parseWorktreePorcelain("")).toEqual([]);
  });
});

describe("realWorktreeLister", () => {
  let tempDir: Awaited<ReturnType<typeof createTempDir>>;
  afterEach(async () => {
    if (tempDir) await tempDir.cleanup();
  });

  test("sees a detached worktree that worktrees.ts's parser drops", async () => {
    tempDir = await createTempDir();
    const source = await createLocalGitRepo(join(tempDir.path, "source"));
    const bare = await createBareClone(source, join(tempDir.path, "api.git"));
    await $`git worktree add ${join(tempDir.path, "on-branch")} -b topic`.cwd(bare).quiet();
    await $`git worktree add --detach ${join(tempDir.path, "loose")}`.cwd(bare).quiet();

    const list = await realWorktreeLister(bare);

    expect(list.find((w) => w.bare)?.path).toBe(bare);
    expect(list.find((w) => w.path === join(tempDir.path, "on-branch"))).toMatchObject({ branch: "topic", detached: false });
    const loose = list.find((w) => w.path === join(tempDir.path, "loose"));
    expect(loose).toMatchObject({ detached: true });
    expect(loose!.branch).toBeUndefined();
  });

  test("a path that isn't a repo gives no worktrees", async () => {
    tempDir = await createTempDir();
    expect(await realWorktreeLister(join(tempDir.path, "missing"))).toEqual([]);
  });
});
