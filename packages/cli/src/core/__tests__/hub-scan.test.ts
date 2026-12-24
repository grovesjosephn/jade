import { describe, test, expect, afterEach } from "bun:test";
import { mkdir } from "fs/promises";
import { join } from "path";
import { listBareRepos, listWorktreeDirs } from "../hub-scan.ts";
import { createTempDir } from "../../test/helpers.ts";

describe("hub scan", () => {
  let tempDir: Awaited<ReturnType<typeof createTempDir>>;

  afterEach(async () => {
    if (tempDir) await tempDir.cleanup();
  });

  test("listBareRepos lists only directories in .bare/", async () => {
    tempDir = await createTempDir();
    const barePath = join(tempDir.path, ".bare");
    await mkdir(join(barePath, "app1"), { recursive: true });
    await mkdir(join(barePath, "app2"), { recursive: true });
    await Bun.write(join(barePath, "file.txt"), "ignored");
    const repos = await listBareRepos(tempDir.path);
    expect(repos).toContain("app1");
    expect(repos).toContain("app2");
    expect(repos).not.toContain("file.txt");
  });

  test("listBareRepos returns empty when .bare missing", async () => {
    tempDir = await createTempDir();
    const repos = await listBareRepos(tempDir.path);
    expect(repos).toEqual([]);
  });

  test("listWorktreeDirs lists directories excluding dotfiles and .bare", async () => {
    tempDir = await createTempDir();
    await mkdir(join(tempDir.path, "main"), { recursive: true });
    await mkdir(join(tempDir.path, "workspace", "feat-auth"), { recursive: true });
    await mkdir(join(tempDir.path, ".bare"), { recursive: true });
    await mkdir(join(tempDir.path, ".hidden"), { recursive: true });
    const dirs = await listWorktreeDirs(tempDir.path);
    expect(dirs).toContain("main");
    expect(dirs).toContain("feat-auth");
    expect(dirs).not.toContain(".bare");
    expect(dirs).not.toContain(".hidden");
  });

  test("listWorktreeDirs returns empty when workspace missing", async () => {
    tempDir = await createTempDir();
    const dirs = await listWorktreeDirs(join(tempDir.path, "nonexistent"));
    expect(dirs).toEqual([]);
  });
});
