import { describe, test, expect, afterEach } from "bun:test";
import { join } from "path";
import { readFileSync, existsSync } from "fs";
import { makeSwitchCommand, type TargetPicker } from "../switch.ts";
import { createFileNavigationState } from "../../adapters/nav-state.ts";
import { CD_FILE_ENV } from "../../adapters/shell-cd.ts";
import { $ } from "bun";
import { createLocalGitRepo, createTempDir, expectsExit, withCapturedConsole } from "../../test/helpers.ts";
import { createMockGitDiscovery } from "../../test/mock-git-discovery.ts";
import { writeWorkspaceMeta } from "../../core/workspace-meta.ts";
import { createNavigationFixture, unmanagedWorktree, type NavigationFixture } from "../../test/navigation-fixture.ts";

describe("jade switch", () => {
  let fx: NavigationFixture | undefined;
  const saved = { cd: process.env[CD_FILE_ENV], tty: [process.stdin.isTTY, process.stdout.isTTY] as const };

  afterEach(async () => {
    if (fx) await fx.tempDir.cleanup();
    fx = undefined;
    if (saved.cd === undefined) delete process.env[CD_FILE_ENV];
    else process.env[CD_FILE_ENV] = saved.cd;
    (process.stdin as any).isTTY = saved.tty[0];
    (process.stdout as any).isTTY = saved.tty[1];
  });

  async function setup(opts: { cwd?: string; pick?: TargetPicker } = {}) {
    fx = await createNavigationFixture();
    const f = fx;
    const cdFile = join(f.tempDir.path, "cd-file");
    const stateFile = join(f.tempDir.path, "state", "nav.json");
    process.env[CD_FILE_ENV] = cdFile;
    const state = createFileNavigationState(stateFile);
    const cwd = opts.cwd ?? f.root;
    const run = (args: Record<string, unknown>, from = cwd) =>
      makeSwitchCommand(f.mock.git, undefined, f.lister, state, opts.pick, from).run!({ args: { hub: f.root, ...args } } as any);
    const requested = () => (existsSync(cdFile) ? readFileSync(cdFile, "utf8").trim() : null);
    return { f, run, requested, state, cdFile };
  }

  test("a workspace name asks the shell to cd to the workspace folder", async () => {
    const { f, run, requested } = await setup();
    await run({ target: "feat" });
    expect(requested()).toBe(join(f.root, "workspace", "feat"));
  });

  test("name/app lands inside the app", async () => {
    const { f, run, requested } = await setup();
    await run({ target: "feat/web" });
    expect(requested()).toBe(f.appPath("feat", "web"));
  });

  test("^ goes to main", async () => {
    const { f, run, requested } = await setup();
    await run({ target: "^" });
    expect(requested()).toBe(join(f.root, "main"));
  });

  test("an unmanaged worktree can be switched to", async () => {
    const { f, run, requested } = await setup();
    f.extraWorktrees.set("api", [unmanagedWorktree("/elsewhere/api-hotfix", { branch: "hotfix" })]);
    await run({ target: "api@hotfix" });
    expect(requested()).toBe("/elsewhere/api-hotfix");
  });

  test("- returns to where you were, and swaps each time", async () => {
    const { f, run, requested } = await setup();
    const inMain = join(f.root, "main", "api");
    const inFeat = join(f.root, "workspace", "feat");

    await run({ target: "feat" }, inMain); // main -> feat
    expect(requested()).toBe(inFeat);

    await run({ target: "-" }, inFeat); // feat -> back to main
    expect(requested()).toBe(join(f.root, "main"));

    await run({ target: "-" }, join(f.root, "main")); // main -> back to feat
    expect(requested()).toBe(inFeat);
  });

  test("- before anything was recorded is an error naming the targets", async () => {
    const { run } = await setup();
    await expectsExit(() => run({ target: "-" }));
  });

  test("previous targets are kept per hub in the state file, not in the hub", async () => {
    const { f, run, state } = await setup();
    await run({ target: "feat" }, join(f.root, "main", "api"));
    expect(state.getPrevious(f.root)).toBe("main");
    expect(existsSync(join(f.root, "jade.json"))).toBe(true);
    expect(readFileSync(join(f.root, "jade.json"), "utf8")).not.toContain("previous");
  });

  test("moving within the same target doesn't change the previous one", async () => {
    const { f, run, state } = await setup();
    state.setPrevious(f.root, "main");
    await run({ target: "feat/api" }, join(f.root, "workspace", "feat"));
    expect(state.getPrevious(f.root)).toBe("main");
  });

  test("an unknown target is an error and requests no cd", async () => {
    const { run, requested } = await setup();
    await expectsExit(() => run({ target: "nope" }));
    expect(requested()).toBeNull();
  });

  test("without the wrapper, the path alone is printed on stdout", async () => {
    const { f, run } = await setup();
    delete process.env[CD_FILE_ENV];
    const errs: string[] = [];
    const origErr = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: unknown) => (errs.push(String(chunk)), true)) as typeof process.stderr.write;
    let logs: string[];
    try {
      logs = await withCapturedConsole(() => run({ target: "feat" }));
    } finally {
      process.stderr.write = origErr;
    }
    expect(logs).toEqual([join(f.root, "workspace", "feat")]);
    expect(errs.join("")).toContain("jade shell install");
  });

  test("with no target and no terminal, the error names the targets", async () => {
    const { run } = await setup();
    (process.stdin as any).isTTY = false;
    const errors: string[] = [];
    const orig = console.error;
    console.error = (...a: unknown[]) => void errors.push(a.join(" "));
    try {
      await expectsExit(() => run({}));
    } finally {
      console.error = orig;
    }
    expect(errors.join("\n")).toContain("Targets: main, feat");
  });

  test("with no target and a terminal, the picker's choice is used", async () => {
    let offered: string[] = [];
    let hereWas: string | null = "unset";
    const pick: TargetPicker = async (targets, here) => {
      offered = targets.map((t) => t.name);
      hereWas = here;
      return "feat";
    };
    const { f, run, requested } = await setup({ pick });
    (process.stdin as any).isTTY = true;
    (process.stdout as any).isTTY = true;
    await run({}, join(f.root, "main", "web"));
    expect(offered).toEqual(["main", "feat"]);
    expect(hereWas).toBe("main");
    expect(requested()).toBe(join(f.root, "workspace", "feat"));
  });

  test("cancelling the picker exits cleanly without a cd", async () => {
    const { run, requested } = await setup({ pick: async () => null });
    (process.stdin as any).isTTY = true;
    (process.stdout as any).isTTY = true;
    await expectsExit(() => run({}), 0);
    expect(requested()).toBeNull();
  });

  test("outside a hub, a clone or a folder of clones it's an error", async () => {
    const { git } = createMockGitDiscovery([]);
    await expectsExit(() =>
      makeSwitchCommand(undefined, undefined, undefined, undefined, undefined, "/", git).run!({ args: { target: "x" } } as any)
    );
  });

  test("in a plain clone it switches to a jade workspace, back with -, and to the clone with ^", async () => {
    const dir = await createTempDir();
    try {
      const api = await createLocalGitRepo(join(dir.path, "code", "api"));
      await $`git branch -M main`.cwd(api).quiet();
      const feat = join(dir.path, "code", "feat");
      await $`git worktree add -q -b feat ${join(feat, "api")}`.cwd(api).quiet();
      await writeWorkspaceMeta(feat, { kind: "standalone", name: "feat", branches: { api: "feat" } });

      const cdFile = join(dir.path, "cd-file");
      process.env[CD_FILE_ENV] = cdFile;
      const state = createFileNavigationState(join(dir.path, "state", "nav.json"));
      const run = (target: string, from: string) =>
        makeSwitchCommand(undefined, undefined, undefined, state, undefined, from).run!({ args: { target } } as any);
      const requested = () => readFileSync(cdFile, "utf8").trim();

      await run("feat", api);
      expect(requested()).toBe(feat);
      await run("-", join(feat, "api"));
      expect(requested()).toBe(api);
      await run("feat/api", api);
      expect(requested()).toBe(join(feat, "api"));
      await run("^", join(feat, "api"));
      expect(requested()).toBe(api);
      // Kept under the clone's path, the scope of a single home.
      expect(state.getPrevious(api)).toBe("feat");
    } finally {
      await dir.cleanup();
    }
  });
});
