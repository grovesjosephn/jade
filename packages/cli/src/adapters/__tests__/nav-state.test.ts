import { describe, test, expect, afterEach } from "bun:test";
import { join } from "path";
import { readFileSync, writeFileSync } from "fs";
import { createFileNavigationState, defaultStatePath } from "../nav-state.ts";
import { createTempDir } from "../../test/helpers.ts";

describe("navigation state", () => {
  let tempDir: Awaited<ReturnType<typeof createTempDir>>;
  afterEach(async () => {
    if (tempDir) await tempDir.cleanup();
  });

  test("nothing saved means no previous target", async () => {
    tempDir = await createTempDir();
    expect(createFileNavigationState(join(tempDir.path, "state", "nav.json")).getPrevious("/hub")).toBeNull();
  });

  test("remembers a previous target per scope, creating the folder", async () => {
    tempDir = await createTempDir();
    const file = join(tempDir.path, "state", "nav.json");
    const state = createFileNavigationState(file);

    state.setPrevious("/hub-a", "feat");
    state.setPrevious("/hub-b", "main");
    state.setPrevious("/hub-a", "other");

    expect(createFileNavigationState(file).getPrevious("/hub-a")).toBe("other");
    expect(createFileNavigationState(file).getPrevious("/hub-b")).toBe("main");
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      "/hub-a": { previous: "other" },
      "/hub-b": { previous: "main" },
    });
  });

  test("a corrupt file reads as empty and is replaced on the next write", async () => {
    tempDir = await createTempDir();
    const file = join(tempDir.path, "nav.json");
    writeFileSync(file, "{ not json");
    const state = createFileNavigationState(file);
    expect(state.getPrevious("/hub")).toBeNull();
    state.setPrevious("/hub", "feat");
    expect(state.getPrevious("/hub")).toBe("feat");
  });

  test("an unwritable location is not an error", async () => {
    tempDir = await createTempDir();
    writeFileSync(join(tempDir.path, "file"), "x");
    // the parent is a file, so the folder can't be created
    expect(() => createFileNavigationState(join(tempDir.path, "file", "nav.json")).setPrevious("/hub", "feat")).not.toThrow();
  });

  test("default path: JADE_STATE_DIR, then XDG_STATE_HOME, then ~/.local/state", () => {
    expect(defaultStatePath({ JADE_STATE_DIR: "/s" }, "/home/u")).toBe("/s/navigation.json");
    expect(defaultStatePath({ XDG_STATE_HOME: "/x" }, "/home/u")).toBe("/x/jade/navigation.json");
    expect(defaultStatePath({}, "/home/u")).toBe("/home/u/.local/state/jade/navigation.json");
  });
});
