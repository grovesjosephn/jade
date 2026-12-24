import { describe, test, expect, afterEach } from "bun:test";
import { chmod } from "fs/promises";
import { existsSync, realpathSync } from "fs";
import { join } from "path";
import { $ } from "bun";
import { gitCheckImport } from "../import-check.ts";
import { realGitProcessRunner } from "../process.ts";
import { importBlockers } from "../../../core/import-check.ts";
import { createLocalGitRepo, createTempDir } from "../../../test/helpers.ts";

describe("checking an import source", () => {
  let tempDir: Awaited<ReturnType<typeof createTempDir>>;
  afterEach(async () => {
    await tempDir?.cleanup();
  });

  test("a failed git command blocks removal instead of reading as 'nothing to lose'", async () => {
    tempDir = await createTempDir();
    // Neither directory is a git repo, so every git command fails.
    const check = await gitCheckImport(join(tempDir.path, "not-a-source"), join(tempDir.path, "not-a-bare"));

    expect(check.inconclusive.length).toBeGreaterThan(0);
    expect(importBlockers(check).join("\n")).toContain("couldn't check");
  });

  test("a healthy source reports nothing inconclusive", async () => {
    tempDir = await createTempDir();
    // macOS temp dirs are symlinked (/var -> /private/var); git reports the real path
    const root = realpathSync(tempDir.path);
    const source = await createLocalGitRepo(join(root, "source"));
    const bare = join(root, "bare");
    await $`git clone --bare ${source} ${bare}`.quiet();

    const check = await gitCheckImport(source, bare);
    expect(check.inconclusive).toEqual([]);
    expect(importBlockers(check)).toEqual([]);
  });
});

describe("the hooks note under the untrusted overrides", () => {
  let tempDir: Awaited<ReturnType<typeof createTempDir>>;
  afterEach(async () => {
    await tempDir?.cleanup();
  });

  test("lists the source's hooks, also when the source is a linked worktree", async () => {
    tempDir = await createTempDir();
    const root = realpathSync(tempDir.path);
    const source = await createLocalGitRepo(join(root, "source"));
    await Bun.write(join(source, ".git", "hooks", "pre-commit"), "#!/bin/sh\n");
    const bare = join(root, "bare");
    await $`git clone --bare ${source} ${bare}`.quiet();

    expect((await gitCheckImport(source, bare)).hooks).toEqual(["pre-commit"]);

    const linked = join(root, "linked");
    await $`git worktree add -b other ${linked}`.cwd(source).quiet();
    expect((await gitCheckImport(linked, bare)).hooks).toEqual(["pre-commit"]);
  });
});

describe("untrusted repos", () => {
  let tempDir: Awaited<ReturnType<typeof createTempDir>>;
  afterEach(async () => {
    await tempDir?.cleanup();
  });

  test("the source's own config can't make git run a program", async () => {
    tempDir = await createTempDir();
    const repo = await createLocalGitRepo(join(tempDir.path, "source"));
    const marker = join(tempDir.path, "ran");
    const hook = join(tempDir.path, "fsmonitor.sh");
    await Bun.write(hook, `#!/bin/sh\ntouch '${marker}'\nprintf '\\0'\n`);
    await chmod(hook, 0o755);
    await $`git config core.fsmonitor ${hook}`.cwd(repo);

    // Control: a plain run does execute the configured program, so this test would notice if
    // git stopped doing so (and the assertion below would then prove nothing).
    await realGitProcessRunner.run(["status", "--porcelain"], { cwd: repo });
    expect(existsSync(marker)).toBe(true);
    await $`rm -f ${marker}`;

    await realGitProcessRunner.run(["status", "--porcelain"], { cwd: repo, untrusted: true });
    expect(existsSync(marker)).toBe(false);
  });
});
