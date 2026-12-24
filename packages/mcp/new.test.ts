import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { realFileSystemBackend } from "../cli/src/adapters/fs-backend.ts";
import type { GitBackend } from "../cli/src/adapters/git/backend.ts";
import { createMockGitBackend } from "../cli/src/test/mock-git-backend.ts";
import { newWorkspace } from "./new.ts";
import type { Project } from "./service.ts";

let hub: string;
let mock: ReturnType<typeof createMockGitBackend>;
beforeEach(async () => {
  hub = await mkdtemp(join(tmpdir(), "jade-mcp-"));
  for (const app of ["api", "web"]) await mkdir(join(hub, ".bare", app), { recursive: true });
  mock = createMockGitBackend();
});
afterEach(() => rm(hub, { recursive: true, force: true }));

const create = (apps: string[], worktreeAdd: GitBackend["worktreeAdd"] = mock.git.worktreeAdd) =>
  newWorkspace({ cwd: hub, git: { ...mock.git, worktreeAdd }, fs: realFileSystemBackend } as Project, "feat", apps);
const path = (...parts: string[]) => join(hub, "workspace", "feat", ...parts);
const meta = async () => JSON.parse(await readFile(path(".jade-group.json"), "utf8"));
const exists = (file: string) => stat(file).then(() => true, () => false);

test("a worktree git made before failing is kept and recorded, and a retry adds the rest", async () => {
  const failing = create(["api"], async (...args) => {
    await mock.git.worktreeAdd(...args);
    throw new Error("hook failed");
  });
  await expect(failing).rejects.toThrow(`Error: hook failed\nGit reported failure. In ${path()} now: api.`);
  expect(await exists(path("api"))).toBe(true);
  expect(await meta()).toEqual({ kind: "subset", branches: { api: "feat" } });

  expect(await create(["api", "web"])).toEqual({ name: "feat", path: path(), apps: ["web"], present: ["api"], failed: [] });
  expect(await meta()).toEqual({ kind: "subset", branches: { api: "feat", web: "feat" } });
});

test("files git doesn't list as a worktree are left alone, unrecorded, and git's error isn't hidden", async () => {
  const failing = create(["api"], async (_, worktree) => {
    await Bun.write(join(worktree, "draft"), "unfinished");
    throw new Error("no space");
  });
  await expect(failing).rejects.toThrow(`Error: no space\nLeft ${path("api")} untouched.`);
  expect(await readFile(path("api", "draft"), "utf8")).toBe("unfinished");
  expect(await exists(path(".jade-group.json"))).toBe(false);
});

test("when nothing was made, git's error is all there is and the new directory is removed", async () => {
  const failing = create(["api"], async () => { throw new Error("no such branch"); });
  await expect(failing).rejects.toMatchObject({ _tag: "RequestError", message: "Error: no such branch" });
  expect(await exists(path())).toBe(false);
});
