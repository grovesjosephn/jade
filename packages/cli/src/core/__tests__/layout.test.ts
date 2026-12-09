import { describe, test, expect, afterEach } from "bun:test";
import { mkdir } from "fs/promises";
import { join } from "path";
import {
  findHub,
  isHub,
  getBarePath,
  getMainWorktreePath,
  getConfigPath,
  listBareRepos,
  listWorktreeDirs,
  placeStandaloneWorkspace,
  standaloneTargetState,
} from "../layout.ts";
import { writeWorkspaceMeta } from "../workspace-meta.ts";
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

describe("placeStandaloneWorkspace", () => {
  test("a workspace goes beside its homes, with one folder per repo even for one repo", () => {
    expect(placeStandaloneWorkspace("login", ["/code/api"])).toEqual({
      ok: true,
      path: "/code/login",
      apps: [{ name: "api", home: "/code/api", path: "/code/login/api" }],
    });
    expect(placeStandaloneWorkspace("search", ["/code/api", "/code/web/", "/code/api"])).toEqual({
      ok: true,
      path: "/code/search",
      apps: [
        { name: "api", home: "/code/api", path: "/code/search/api" },
        { name: "web", home: "/code/web", path: "/code/search/web" },
      ],
    });
  });

  test("refuses unusable names, no repos, homes in different directories, and a home's own name", () => {
    const reason = (r: ReturnType<typeof placeStandaloneWorkspace>) => (r.ok ? "" : r.reason);
    expect(reason(placeStandaloneWorkspace("../x", ["/code/api"]))).toContain("can't be a workspace name");
    expect(reason(placeStandaloneWorkspace("-x", ["/code/api"]))).toContain("can't be a workspace name");
    expect(reason(placeStandaloneWorkspace("x", []))).toContain("at least one repo");
    expect(reason(placeStandaloneWorkspace("x", ["/code/api", "/other/api"]))).toContain("different directories");
    expect(reason(placeStandaloneWorkspace("api", ["/code/api"]))).toContain("the clone at /code/api");
  });
});

describe("standaloneTargetState", () => {
  let tempDir: Awaited<ReturnType<typeof createTempDir>>;
  afterEach(async () => {
    if (tempDir) await tempDir.cleanup();
  });

  test("free when nothing is there, workspace with a standalone marker, taken otherwise", async () => {
    tempDir = await createTempDir();
    expect(await standaloneTargetState(join(tempDir.path, "login"))).toBe("free");

    await mkdir(join(tempDir.path, "taken"));
    expect(await standaloneTargetState(join(tempDir.path, "taken"))).toBe("taken");

    await mkdir(join(tempDir.path, "login"));
    await writeWorkspaceMeta(join(tempDir.path, "login"), { kind: "standalone", name: "login", branches: { api: "login" } });
    expect(await standaloneTargetState(join(tempDir.path, "login"))).toBe("workspace");

    // A hub-style marker isn't a pre-hub workspace, and a file is never usable.
    await mkdir(join(tempDir.path, "review"));
    await writeWorkspaceMeta(join(tempDir.path, "review"), { kind: "review", branches: {} });
    expect(await standaloneTargetState(join(tempDir.path, "review"))).toBe("taken");
    await Bun.write(join(tempDir.path, "file"), "x");
    expect(await standaloneTargetState(join(tempDir.path, "file"))).toBe("taken");
  });
});
