import { describe, test, expect, afterEach } from "bun:test";
import { join } from "path";
import { $ } from "bun";
import { gitCompareToBase } from "../compare.ts";
import { gitOriginUrl } from "../remotes.ts";
import { gitWorktreeAdd } from "../worktrees.ts";
import { createTempDir, createLocalGitRepo, createBareClone } from "../../../test/helpers.ts";

/** Commit an empty change so histories can be built without touching files. */
async function commit(repo: string, message: string) {
  await $`git -c user.email=t@t -c user.name=T commit --allow-empty -m ${message}`.cwd(repo).quiet();
}

describe("gitCompareToBase", () => {
  let tempDir: Awaited<ReturnType<typeof createTempDir>>;

  afterEach(async () => {
    if (tempDir) await tempDir.cleanup();
  });

  /** A source repo, its bare clone (origin = source) and a worktree on `feat`. */
  async function setup() {
    tempDir = await createTempDir();
    const source = join(tempDir.path, "source");
    await createLocalGitRepo(source);
    const bare = join(tempDir.path, "bare");
    await createBareClone(source, bare);
    const branch = (await $`git rev-parse --abbrev-ref HEAD`.cwd(source).text()).trim();
    const worktree = join(tempDir.path, "feat");
    await gitWorktreeAdd(bare, worktree, "feat");
    return { source, bare, worktree, branch };
  }

  /** Move origin forward by `n` commits and fetch them into the bare repo. */
  async function originAdvances(source: string, bare: string, n: number) {
    for (let i = 0; i < n; i++) await commit(source, `upstream ${i}`);
    await $`git fetch origin`.cwd(bare).quiet();
  }

  test("is up to date right after a clone", async () => {
    const { worktree, branch } = await setup();
    expect(await gitCompareToBase(worktree, branch)).toEqual({
      ref: `origin/${branch}`,
      behind: 0,
      ahead: 0,
      related: true,
    });
  });

  test("counts commits origin has that the branch lacks as behind, not ahead", async () => {
    const { source, bare, worktree, branch } = await setup();
    await originAdvances(source, bare, 3);
    const result = await gitCompareToBase(worktree, branch);
    expect(result).toEqual({ ref: `origin/${branch}`, behind: 3, ahead: 0, related: true });
  });

  test("counts the branch's own commits as ahead, not behind", async () => {
    const { worktree, branch } = await setup();
    await commit(worktree, "mine 1");
    await commit(worktree, "mine 2");
    const result = await gitCompareToBase(worktree, branch);
    expect(result).toEqual({ ref: `origin/${branch}`, behind: 0, ahead: 2, related: true });
  });

  test("reports both sides when the branch has diverged (asymmetric, so a swap is caught)", async () => {
    const { source, bare, worktree, branch } = await setup();
    await commit(worktree, "mine");
    await originAdvances(source, bare, 4);
    const result = await gitCompareToBase(worktree, branch);
    expect(result).toEqual({ ref: `origin/${branch}`, behind: 4, ahead: 1, related: true });
  });

  test("a diverged branch is still related: they meet at the clone's commit", async () => {
    const { source, bare, worktree, branch } = await setup();
    await commit(worktree, "mine");
    await originAdvances(source, bare, 1);
    expect((await gitCompareToBase(worktree, branch))?.related).toBe(true);
  });

  test("flags an origin whose history shares nothing with the branch", async () => {
    const { bare, worktree, branch } = await setup();
    // Point origin at an unrelated repository and fetch it: this is the
    // "origin is the wrong repo" case the check exists for.
    const other = join(tempDir.path, "other");
    await createLocalGitRepo(other);
    // Same content and message as the source's root would hash identically when
    // made in the same second, so give this root its own message.
    await $`git -c user.email=t@t -c user.name=T commit --amend --allow-empty -m "unrelated root"`.cwd(other).quiet();
    await commit(other, "other 1");
    await $`git branch -M ${branch}`.cwd(other).quiet();
    await $`git remote set-url origin ${other}`.cwd(bare).quiet();
    await $`git fetch origin`.cwd(bare).quiet();
    await commit(worktree, "mine");
    const result = await gitCompareToBase(worktree, branch);
    expect(result?.related).toBe(false);
    expect(result?.ref).toBe(`origin/${branch}`);
  });

  test("returns null when neither origin nor the bare repo has the branch", async () => {
    const { worktree } = await setup();
    expect(await gitCompareToBase(worktree, "no-such-branch")).toBeNull();
  });

  test("never takes a name that isn't a branch for the commit git could make of it", async () => {
    const { worktree, branch } = await setup();
    await commit(worktree, "mine");
    const sha = (await $`git rev-parse HEAD`.cwd(worktree).text()).trim();
    for (const name of [`${branch}~0`, `${branch}^{commit}`, `x-1-g${sha.slice(0, 10)}`, `${branch}..${branch}`]) {
      expect(await gitCompareToBase(worktree, name)).toBeNull();
    }
  });

  test("falls back to the bare repo's own branch when there's no origin ref", async () => {
    tempDir = await createTempDir();
    const source = join(tempDir.path, "source");
    await createLocalGitRepo(source);
    const bare = join(tempDir.path, "bare");
    await createBareClone(source, bare);
    const branch = (await $`git rev-parse --abbrev-ref HEAD`.cwd(source).text()).trim();
    const worktree = join(tempDir.path, "feat");
    await gitWorktreeAdd(bare, worktree, "feat");
    // Forget origin entirely, as for an app that was never published.
    await $`git remote remove origin`.cwd(bare).quiet();
    await commit(worktree, "mine");
    expect(await gitCompareToBase(worktree, branch)).toEqual({
      ref: branch,
      behind: 0,
      ahead: 1,
      related: true,
    });
  });
});

describe("gitOriginUrl", () => {
  let tempDir: Awaited<ReturnType<typeof createTempDir>>;

  afterEach(async () => {
    if (tempDir) await tempDir.cleanup();
  });

  test("returns origin's URL, or null without an origin", async () => {
    tempDir = await createTempDir();
    const source = join(tempDir.path, "source");
    await createLocalGitRepo(source);
    const bare = join(tempDir.path, "bare");
    await createBareClone(source, bare);
    expect(await gitOriginUrl(bare)).toBe(source);
    await $`git remote remove origin`.cwd(bare).quiet();
    expect(await gitOriginUrl(bare)).toBeNull();
  });
});
