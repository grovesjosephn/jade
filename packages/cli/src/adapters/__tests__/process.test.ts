import { describe, test, expect, afterEach } from "bun:test";
import { chmod } from "fs/promises";
import { join } from "path";
import { resolveBin, runProcess } from "../process.ts";
import { realGitProcessRunner } from "../git-process.ts";
import { runGh } from "../gh.ts";
import { createTempDir } from "../../test/helpers.ts";

describe("runProcess", () => {
  test("passes arguments literally: no shell expansion, globbing or splitting", async () => {
    // printf reuses its format for each argument, so every operand shows up on its own, unexpanded
    const r = await runProcess("/usr/bin/printf", ["[%s]", "a b;c", "*", "$HOME", "$(echo hi)"]);
    expect(r).toEqual({ stdout: "[a b;c][*][$HOME][$(echo hi)]", stderr: "", exitCode: 0 });
  });

  test("a program that can't start is exit 127, not a throw", async () => {
    const r = await runProcess("/no/such/program-xyz", []);
    expect(r.exitCode).toBe(127);
    expect(r.stderr).toContain("could not run /no/such/program-xyz");
  });

  test("closes stdin so a child can't wait on a prompt", async () => {
    const r = await runProcess("/bin/cat", []);
    expect(r).toEqual({ stdout: "", stderr: "", exitCode: 0 });
  });

  test("resolveBin prefers an override, then PATH, then the bare name", () => {
    process.env.JADE_TEST_BIN = "/custom/bin";
    try {
      expect(resolveBin("git", "JADE_TEST_BIN")).toBe("/custom/bin");
    } finally {
      delete process.env.JADE_TEST_BIN;
    }
    expect(resolveBin("git")).toContain("git");
    expect(resolveBin("definitely-not-a-program-xyz")).toBe("definitely-not-a-program-xyz");
  });

  test("gh reports a missing binary as an ordinary failure", async () => {
    process.env.JADE_GH_BIN = "/no/such/gh";
    try {
      const r = await runGh(["--version"]);
      expect(r.ok).toBe(false);
      expect(r.output).toContain("could not run");
    } finally {
      delete process.env.JADE_GH_BIN;
    }
  });
});

describe("git runner environment", () => {
  let tempDir: Awaited<ReturnType<typeof createTempDir>>;
  afterEach(async () => {
    delete process.env.LC_ALL;
    delete process.env.JADE_GIT_BIN;
    await tempDir?.cleanup();
  });

  test("JADE_GIT_BIN pins the executable, and git never prompts and gets English messages without touching the encoding", async () => {
    tempDir = await createTempDir();
    const fake = join(tempDir.path, "fake-git");
    await Bun.write(fake, '#!/bin/sh\necho "args=$*"\necho "prompt=$GIT_TERMINAL_PROMPT"\necho "msg=$LC_MESSAGES"\necho "lcall=$LC_ALL"\n');
    process.env.LC_ALL = "fr_FR.UTF-8"; // a user's LC_ALL would override LC_MESSAGES, so it must be dropped
    await chmod(fake, 0o755);
    process.env.JADE_GIT_BIN = fake;

    const r = await realGitProcessRunner.run(["status", "--porcelain"], { cwd: tempDir.path });
    expect(r.stdout).toContain("args=status --porcelain");
    expect(r.stdout).toContain("prompt=0");
    expect(r.stdout).toContain("msg=C");
    expect(r.stdout).toContain("lcall=\n");

    const u = await realGitProcessRunner.run(["status"], { cwd: tempDir.path, untrusted: true });
    expect(u.stdout).toContain("args=-c core.fsmonitor=false -c core.hooksPath=/dev/null status");
  });
});
