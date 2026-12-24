import { describe, test, expect, afterEach } from "bun:test";
import { join } from "path";
import { existsSync } from "fs";
import { $ } from "bun";
import { gitGetDefaultBranch } from "../refs.ts";
import { gitWorktreeAdd, gitWorktreeList, gitWorktreeRemove } from "../worktrees.ts";
import { createTempDir, createBareClone } from "../../../test/helpers.ts";

/**
 * Real-git coverage for the safety rules: worktrees aren't force-removed,
 * existing branches keep their upstream, the default branch of an ordinary
 * clone isn't just its HEAD, and a branch conflict can be refused.
 */
describe("git safety", () => {
  let tempDir: Awaited<ReturnType<typeof createTempDir>>;

  afterEach(async () => {
    if (tempDir) await tempDir.cleanup();
  });

  /** A repo on `main` with one commit, plus the given extra branches */
  async function makeRepo(dir: string, branch = "main", extra: string[] = []) {
    await $`git init -q -b ${branch} ${dir}`.quiet();
    await $`git config user.email test@test.com`.cwd(dir).quiet();
    await $`git config user.name Test`.cwd(dir).quiet();
    await Bun.write(join(dir, "README.md"), "# repo\n");
    await $`git add README.md`.cwd(dir).quiet();
    await $`git commit -q -m init`.cwd(dir).quiet();
    for (const b of extra) await $`git branch ${b}`.cwd(dir).quiet();
    return dir;
  }

  async function setupBare(extra: string[] = []) {
    tempDir = await createTempDir();
    const source = await makeRepo(join(tempDir.path, "source"), "main", extra);
    const bare = await createBareClone(source, join(tempDir.path, "bare"));
    return { source, bare };
  }

  const upstreamOf = (cwd: string, branch: string) =>
    $`git rev-parse --abbrev-ref ${branch}@{upstream}`.cwd(cwd).nothrow().quiet().text().then((s) => s.trim());

  describe("gitWorktreeRemove", () => {
    test("refuses a worktree with uncommitted changes and leaves it in place", async () => {
      const { bare } = await setupBare();
      const wt = join(tempDir.path, "wt");
      await gitWorktreeAdd(bare, wt, "main");
      await Bun.write(join(wt, "new.txt"), "unsaved\n");

      await expect(gitWorktreeRemove(bare, wt)).rejects.toThrow();
      expect(existsSync(join(wt, "new.txt"))).toBe(true);
      expect((await gitWorktreeList(bare)).some((w) => w.path.endsWith("/wt"))).toBe(true);
    });

    test("removes a dirty worktree when forced", async () => {
      const { bare } = await setupBare();
      const wt = join(tempDir.path, "wt");
      await gitWorktreeAdd(bare, wt, "main");
      await Bun.write(join(wt, "README.md"), "changed\n");

      await gitWorktreeRemove(bare, wt, { force: true });
      expect(existsSync(wt)).toBe(false);
    });

    test("ignored files don't block a non-forced remove", async () => {
      tempDir = await createTempDir();
      const source = await makeRepo(join(tempDir.path, "source"));
      await Bun.write(join(source, ".gitignore"), ".env\n");
      await $`git add .gitignore`.cwd(source).quiet();
      await $`git commit -q -m ignore`.cwd(source).quiet();
      const bare = await createBareClone(source, join(tempDir.path, "bare"));
      const wt = join(tempDir.path, "wt");
      await gitWorktreeAdd(bare, wt, "main");
      await Bun.write(join(wt, ".env"), "SECRET=1\n");

      await gitWorktreeRemove(bare, wt);
      expect(existsSync(wt)).toBe(false);
    });
  });

  describe("gitWorktreeAdd upstream", () => {
    test("an existing branch keeps the upstream it already has", async () => {
      const { bare } = await setupBare(["feat", "other"]);
      await $`git branch --set-upstream-to=origin/other feat`.cwd(bare).quiet();

      const wt = join(tempDir.path, "wt");
      expect(await gitWorktreeAdd(bare, wt, "feat")).toBe("feat");
      expect(await upstreamOf(wt, "feat")).toBe("origin/other");
    });

    test("an existing branch with no upstream gets origin/<branch>", async () => {
      const { bare } = await setupBare(["feat"]);
      const wt = join(tempDir.path, "wt");
      await gitWorktreeAdd(bare, wt, "feat");
      expect(await upstreamOf(wt, "feat")).toBe("origin/feat");
    });

    test("a suffixed branch still tracks origin/<branch>", async () => {
      const { bare } = await setupBare(["feat"]);
      await gitWorktreeAdd(bare, join(tempDir.path, "wt1"), "feat");
      const wt2 = join(tempDir.path, "wt2");
      const actual = await gitWorktreeAdd(bare, wt2, "feat");
      expect(actual).toMatch(/^feat-[a-f0-9]{7}$/);
      expect(await upstreamOf(wt2, actual!)).toBe("origin/feat");
    });
  });

  describe("gitWorktreeAdd onConflict", () => {
    test('"refuse" names the worktree holding the branch and creates nothing', async () => {
      const { bare } = await setupBare(["feat"]);
      const wt1 = join(tempDir.path, "wt1");
      await gitWorktreeAdd(bare, wt1, "feat");
      const wt2 = join(tempDir.path, "wt2");

      await expect(gitWorktreeAdd(bare, wt2, "feat", { onConflict: "refuse" })).rejects.toThrow(
        /Branch 'feat' is already checked out at .*wt1/
      );
      expect(existsSync(wt2)).toBe(false);
      const branches = await $`git for-each-ref --format="%(refname:short)" refs/heads`.cwd(bare).quiet().text();
      expect(branches).not.toMatch(/feat-/);
    });

    test('"refuse" passes on git\'s reason for a name clash instead of suffixing', async () => {
      const { bare } = await setupBare(["test/x"]);
      const wt = join(tempDir.path, "wt");
      await expect(gitWorktreeAdd(bare, wt, "test", { onConflict: "refuse" })).rejects.toThrow(
        /Can't use branch 'test'/
      );
      expect(existsSync(wt)).toBe(false);
    });

    test('the default is still "suffix"', async () => {
      const { bare } = await setupBare(["test/x"]);
      const actual = await gitWorktreeAdd(bare, join(tempDir.path, "wt"), "test");
      expect(actual).toMatch(/^test-[a-f0-9]{7}$/);
    });
  });

  describe("gitGetDefaultBranch", () => {
    test("a bare repo still answers with its HEAD", async () => {
      const { bare } = await setupBare(["develop"]);
      await $`git symbolic-ref HEAD refs/heads/develop`.cwd(bare).quiet();
      expect(await gitGetDefaultBranch(bare)).toBe("develop");
    });

    test("a clone on a feature branch answers with origin/HEAD, not the checkout", async () => {
      tempDir = await createTempDir();
      const upstream = await makeRepo(join(tempDir.path, "upstream"), "main", ["develop"]);
      await $`git symbolic-ref HEAD refs/heads/develop`.cwd(upstream).quiet();
      const clone = join(tempDir.path, "clone");
      await $`git clone -q ${upstream} ${clone}`.quiet();
      await $`git checkout -q -b feature`.cwd(clone).quiet();

      expect(await gitGetDefaultBranch(clone)).toBe("develop");
    });

    test("with no origin, a local main wins over the checked-out branch", async () => {
      tempDir = await createTempDir();
      const repo = await makeRepo(join(tempDir.path, "repo"), "main");
      await $`git checkout -q -b feature`.cwd(repo).quiet();
      expect(await gitGetDefaultBranch(repo)).toBe("main");
    });

    test("master when there's no main", async () => {
      tempDir = await createTempDir();
      const repo = await makeRepo(join(tempDir.path, "repo"), "master");
      await $`git checkout -q -b feature`.cwd(repo).quiet();
      expect(await gitGetDefaultBranch(repo)).toBe("master");
    });

    test("falls back to HEAD when neither origin/HEAD, main nor master exists", async () => {
      tempDir = await createTempDir();
      const repo = await makeRepo(join(tempDir.path, "repo"), "trunk");
      await $`git checkout -q -b feature`.cwd(repo).quiet();
      expect(await gitGetDefaultBranch(repo)).toBe("feature");
    });
  });
});
