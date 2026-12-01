import { describe, test, expect, afterEach } from "bun:test";
import { join } from "path";
import { mkdir } from "fs/promises";
import {
  expectedBranch,
  hasWorkspaceMarker,
  readStandaloneMeta,
  readWorkspaceMeta,
  recordAppBranch,
  writeWorkspaceMeta,
} from "../workspace-meta.ts";
import { createTempDir } from "../../test/helpers.ts";

describe("recordAppBranch", () => {
  let tempDir: Awaited<ReturnType<typeof createTempDir>>;

  afterEach(async () => {
    if (tempDir) await tempDir.cleanup();
  });

  async function workspace() {
    tempDir = await createTempDir();
    const path = join(tempDir.path, "workspace", "feat");
    await mkdir(path, { recursive: true });
    return path;
  }

  test("adds the app to a workspace that has metadata", async () => {
    const path = await workspace();
    await writeWorkspaceMeta(path, { kind: "review", ticket: "JADE-1", branches: { api: "JADE-1-api" } });
    expect(await recordAppBranch(path, "feat", "web", "JADE-1-web")).toBe("recorded");
    expect((await readWorkspaceMeta(path))?.branches).toEqual({ api: "JADE-1-api", web: "JADE-1-web" });
  });

  test("writes nothing for a plain workspace, and says whether the branch matches it", async () => {
    const path = await workspace();
    expect(await recordAppBranch(path, "feat", "api", "feat")).toBe("default");
    expect(await recordAppBranch(path, "feat", "api", "feat-a1b2c3d")).toBe("mismatch");
    expect(await readWorkspaceMeta(path)).toBeNull();
  });
});

describe("the standalone marker", () => {
  let tempDir: Awaited<ReturnType<typeof createTempDir>>;

  afterEach(async () => {
    if (tempDir) await tempDir.cleanup();
  });

  test("round-trips name, kind and branches, and stores no home paths", async () => {
    tempDir = await createTempDir();
    const path = join(tempDir.path, "login");
    await mkdir(path);
    const meta = { kind: "standalone" as const, name: "login", branches: { api: "login", web: "feature/login" } };
    await writeWorkspaceMeta(path, meta);
    expect(await readWorkspaceMeta(path)).toEqual(meta);
    expect(await readStandaloneMeta(path)).toEqual(meta);
    expect(await hasWorkspaceMarker(path)).toBe(true);
    expect(expectedBranch("login", "web", meta)).toBe("feature/login");
    expect(expectedBranch("login", "ui", meta)).toBeNull();
  });

  test("another kind, an unknown kind or a corrupt file is not a standalone marker, but still a marker", async () => {
    tempDir = await createTempDir();
    const path = join(tempDir.path, "x");
    await mkdir(path);

    await writeWorkspaceMeta(path, { kind: "subset", branches: { api: "x" } });
    expect(await readStandaloneMeta(path)).toBeNull();

    // A kind from a newer jade reads as no metadata (the default shape), as older jade does with "standalone".
    await Bun.write(join(path, ".jade-group.json"), JSON.stringify({ kind: "someday", branches: {} }));
    expect(await readWorkspaceMeta(path)).toBeNull();
    expect(await readStandaloneMeta(path)).toBeNull();

    await Bun.write(join(path, ".jade-group.json"), "{oops");
    expect(await readStandaloneMeta(path)).toBeNull();
    expect(await hasWorkspaceMarker(path)).toBe(true);
    expect(await hasWorkspaceMarker(tempDir.path)).toBe(false);
  });
});
