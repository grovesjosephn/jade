import { describe, test, expect, afterEach } from "bun:test";
import { join } from "path";
import { writeFile } from "fs/promises";
import { $ } from "bun";
import { makeStatusCommand } from "../status.ts";
import { createLocalGitRepo, createTempDir, expectsExit, withCapturedConsole, type TempDir } from "../../test/helpers.ts";
import { createMockGitDiscovery } from "../../test/mock-git-discovery.ts";
import { writeWorkspaceMeta } from "../../core/workspace-meta.ts";
import initCommand from "../init.ts";

describe("jade status before the hub", () => {
  let tmp: TempDir;
  afterEach(async () => {
    await tmp?.cleanup();
  });

  async function clone(): Promise<string> {
    tmp = await createTempDir();
    const api = await createLocalGitRepo(join(tmp.path, "code", "api"));
    await $`git branch -M main`.cwd(api).quiet();
    return api;
  }

  const status = (cwd: string, args: Record<string, unknown> = {}) =>
    withCapturedConsole(() =>
      makeStatusCommand(undefined, async () => "{}", undefined, undefined, undefined, cwd).run!({ args } as any)
    ).then((lines) => lines.join("\n"));

  test("in a lone clone it names the stage solo and suggests jade new", async () => {
    const api = await clone();
    const out = await status(api);
    expect(out).toContain("stage: solo");
    expect(out).toContain(`api  ${api}  (default branch: main)`);
    expect(out).toContain("workspaces:\n  (none)");
    expect(out).toContain("jade new <name>");
  });

  test("--json has view standalone and the stage, and no hub path", async () => {
    const api = await clone();
    const feat = join(tmp.path, "code", "feat");
    await $`git worktree add -q -b feat ${join(feat, "api")}`.cwd(api).quiet();
    await writeWorkspaceMeta(feat, { kind: "standalone", name: "feat", branches: { api: "feat" } });
    await writeFile(join(feat, "api", "dirt.txt"), "x\n");
    await $`git worktree add -q -b spike ${join(tmp.path, "code", "spike")}`.cwd(api).quiet();

    const json = JSON.parse(await status(join(feat, "api"), { json: true, root: true }));
    expect(json.view).toBe("standalone");
    expect(json.stage).toBe("parallel");
    expect(json).not.toHaveProperty("hub");
    expect(json).not.toHaveProperty("root");
    expect(json.scope).toBe(api);
    expect(json.current).toBe("feat");
    expect(json.homes).toEqual([{ name: "api", path: api, defaultBranch: "main" }]);
    expect(json.workspaces).toEqual([
      {
        name: "feat",
        path: feat,
        current: true,
        apps: [
          {
            name: "api",
            path: join(feat, "api"),
            present: true,
            home: api,
            branch: "feat",
            expectedBranch: "feat",
            detached: false,
            dirty: true,
          },
        ],
      },
    ]);
    expect(json.unmanaged.map((u: { path: string }) => u.path)).toEqual([join(tmp.path, "code", "spike")]);
  });

  test("plain output stars the current workspace and lists hand-made worktrees", async () => {
    const api = await clone();
    const feat = join(tmp.path, "code", "feat");
    await $`git worktree add -q -b feat ${join(feat, "api")}`.cwd(api).quiet();
    await writeWorkspaceMeta(feat, { kind: "standalone", name: "feat", branches: { api: "feat" } });
    await $`git worktree add -q -b spike ${join(tmp.path, "code", "spike")}`.cwd(api).quiet();

    const out = await status(join(feat, "api"));
    expect(out).toContain("stage: parallel");
    expect(out).toContain(`* feat  ${feat}`);
    expect(out).toContain("      api  feat");
    expect(out).toContain(`${join(tmp.path, "code", "spike")}  (spike)`);
    expect(out).not.toContain("jade new <name>");
  });

  test("a named workspace that doesn't exist is an error", async () => {
    const api = await clone();
    await expectsExit(async () => void (await status(api, { name: "nope" })));
  });

  test("nowhere jade can work still exits 1", async () => {
    tmp = await createTempDir();
    const { git } = createMockGitDiscovery([]);
    await expectsExit(() =>
      makeStatusCommand(undefined, async () => "{}", undefined, undefined, git, tmp.path).run!({ args: { json: true } } as any)
    );
  });

  test("--hub skips discovery entirely", async () => {
    tmp = await createTempDir();
    const hub = join(tmp.path, "hub");
    await initCommand.run!({ args: { path: hub } } as any);
    const { git, calls } = createMockGitDiscovery([]);
    const out = await withCapturedConsole(() =>
      makeStatusCommand(undefined, async () => "{}", undefined, undefined, git, tmp.path).run!({
        args: { hub, json: true },
      } as any)
    );
    expect(JSON.parse(out.join("")).view).toBe("hub");
    expect(calls).toEqual([]);
  });
});
