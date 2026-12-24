import { describe, test, expect, afterEach } from "bun:test";
import { mkdir } from "fs/promises";
import { join } from "path";
import { placeStandaloneWorkspace, standaloneTargetState } from "../standalone-placement.ts";
import { writeWorkspaceMeta } from "../workspace-meta.ts";
import { createTempDir } from "../../test/helpers.ts";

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
