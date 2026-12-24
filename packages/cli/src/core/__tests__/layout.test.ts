import { describe, test, expect, afterEach } from "bun:test";
import { mkdir } from "fs/promises";
import { join } from "path";
import { findHub, isHub, getBarePath, getMainWorktreePath, getConfigPath } from "../layout.ts";
import { createTempDir } from "../../test/helpers.ts";

describe("workspace", () => {
  let tempDir: Awaited<ReturnType<typeof createTempDir>>;

  afterEach(async () => {
    if (tempDir) await tempDir.cleanup();
  });

  test("findHub finds .bare walking up from nested dir", async () => {
    tempDir = await createTempDir();
    await mkdir(join(tempDir.path, ".bare"), { recursive: true });
    await mkdir(join(tempDir.path, "nested", "deep"), { recursive: true });
    const root = await findHub(join(tempDir.path, "nested", "deep"));
    expect(root).toBe(tempDir.path);
  });

  test("findHub returns null when no workspace exists", async () => {
    tempDir = await createTempDir();
    await mkdir(join(tempDir.path, "empty"), { recursive: true });
    const root = await findHub(join(tempDir.path, "empty"));
    expect(root).toBeNull();
  });

  test("isHub returns true when .bare exists", async () => {
    tempDir = await createTempDir();
    await mkdir(join(tempDir.path, ".bare"), { recursive: true });
    const valid = await isHub(tempDir.path);
    expect(valid).toBe(true);
  });

  test("isHub returns false when .bare missing", async () => {
    tempDir = await createTempDir();
    const valid = await isHub(tempDir.path);
    expect(valid).toBe(false);
  });

  test("getBarePath returns expected path", () => {
    const root = "/workspace";
    expect(getBarePath(root)).toEndWith(".bare");
    expect(getBarePath(root)).toContain("workspace");
  });

  test("getMainWorktreePath returns expected path", () => {
    const root = "/workspace";
    expect(getMainWorktreePath(root)).toEndWith("main");
    expect(getMainWorktreePath(root)).toContain("workspace");
  });

  test("getConfigPath returns expected path", () => {
    const root = "/workspace";
    expect(getConfigPath(root)).toEndWith("jade.json");
    expect(getConfigPath(root)).toContain("workspace");
  });
});
