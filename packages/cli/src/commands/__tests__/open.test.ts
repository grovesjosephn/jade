import { describe, test, expect, afterEach, beforeEach } from "bun:test";
import { join } from "path";
import { makeOpenCommand, type HerdrTuiRunner, type TmuxRunner, type TmuxAttacher, type RexRunner } from "../open.ts";
import { makeAddCommand } from "../add.ts";
import { createTempDir, withCapturedConsole, expectsExit } from "../../test/helpers.ts";
import { createMockGitBackend } from "../../test/mock-git-backend.ts";
import { createMockFileSystemBackend, type MockFileSystemBackend } from "../../test/mock-filesystem-backend.ts";
import { createMockConfigBackend, type MockConfigBackend } from "../../test/mock-config-backend.ts";
import { makeInitCommand } from "../init.ts";

/**
 * Fake herdr-tui runner. Records every invocation and returns canned JSON for the
 * read commands open.ts parses. `existingLabels` seeds `workspace list` so the
 * focus-existing path can be exercised.
 */
function captureHerdrTui(existingLabels: string[] = []): { runHerdrTui: HerdrTuiRunner; calls: string[][] } {
  const calls: string[][] = [];
  const runHerdrTui: HerdrTuiRunner = async (args) => {
    calls.push(args);
    if (args[0] === "workspace" && args[1] === "list") {
      return JSON.stringify({
        result: {
          workspaces: existingLabels.map((label, i) => ({ label, workspace_id: `w${i}` })),
        },
      });
    }
    if (args[0] === "workspace" && args[1] === "create") {
      return JSON.stringify({
        result: { workspace: { workspace_id: "wNEW" }, tab: { tab_id: "wNEW:t1" } },
      });
    }
    return "";
  };
  return { runHerdrTui, calls };
}

/** Herdr runner that fails the test if invoked — used by tmux-path tests. */
const unusedHerdrTui: HerdrTuiRunner = async () => {
  throw new Error("herdr-tui should not be called on the tmux path");
};

/**
 * Fake tmux runner. Records every invocation; `has-session` reports
 * `sessionExists` via exit code (tmux's actual signal for "not found"),
 * everything else reports success.
 */
function captureTmux(sessionExists = false): { runTmux: TmuxRunner; calls: string[][] } {
  const calls: string[][] = [];
  const runTmux: TmuxRunner = async (args) => {
    calls.push(args);
    if (args[0] === "has-session") {
      return { stdout: "", stderr: "", exitCode: sessionExists ? 0 : 1 };
    }
    return { stdout: "", stderr: "", exitCode: 0 };
  };
  return { runTmux, calls };
}

/** tmux runner that fails the test if invoked — used by herdr-tui-path tests. */
const unusedTmux: TmuxRunner = async () => {
  throw new Error("tmux should not be called on the herdr-tui path");
};

/**
 * Fake tmux attacher. Records the session name it was asked to attach to and
 * resolves with `exitCode` (simulating the user detaching).
 */
function captureAttach(exitCode = 0): { attachTmux: TmuxAttacher; calls: string[] } {
  const calls: string[] = [];
  const attachTmux: TmuxAttacher = async (target) => {
    calls.push(target);
    return exitCode;
  };
  return { attachTmux, calls };
}

/** Attacher that fails the test if invoked — used when a client is already attached. */
const unusedAttach: TmuxAttacher = async () => {
  throw new Error("attachTmux should not be called when a tmux client is already attached");
};

/**
 * Fake Rex runner. Records every invocation and returns canned JSON for the
 * read commands open.ts parses. `existingLabels` seeds `rex ls` (session ids
 * s0, s1, …); `selectFails` makes `session.select` fail the way Rex.app does
 * with Remote Control off.
 */
function captureRex(
  existingLabels: string[] = [],
  opts: { selectFails?: boolean; appClients?: string[] } = {}
): { runRex: RexRunner; calls: string[][] } {
  const calls: string[][] = [];
  const appClients = opts.appClients ?? ["client:app"];
  const runRex: RexRunner = async (args) => {
    calls.push(args);
    if (args[0] === "ls") {
      return JSON.stringify({ sessions: existingLabels.map((label, i) => ({ session_id: `s${i}`, label })) });
    }
    if (args[0] === "new") {
      return JSON.stringify({ session_id: "sNEW", label: null, initial_windows: [{ window_id: "wROOT", block_ids: ["b1"] }] });
    }
    if (args[0] === "window" && args[1] === "new") {
      return JSON.stringify({ window_id: `w-${args[4]}`, block_ids: ["b"] });
    }
    if (args[0] === "client" && args[1] === "ls") {
      return JSON.stringify({
        clients: [
          { client_id: "client:cli", principal: {} },
          ...appClients.map((client_id) => ({ client_id, info: { kind: "app", name: "Rex" } })),
        ],
      });
    }
    if (args.includes("session.select") && opts.selectFails) {
      throw new Error("Rex.app is not accepting actions. Turn on Remote Control in its Settings under General.");
    }
    return "";
  };
  return { runRex, calls };
}

/** Rex runner that fails the test if invoked — used by the herdr-tui and tmux paths. */
const unusedRex: RexRunner = async () => {
  throw new Error("rex should not be called on this path");
};

describe("open command", () => {
  let tempDir: Awaited<ReturnType<typeof createTempDir>>;
  const origHerdrEnv = process.env.HERDR_ENV;
  const origTmuxEnv = process.env.TMUX;
  const origRexBlock = process.env.REX_BLOCK;

  // Tests below run inside whatever terminal runs `bun test`, so start each
  // one outside Rex; the Rex tests set REX_BLOCK themselves.
  beforeEach(() => {
    delete process.env.REX_BLOCK;
  });

  afterEach(async () => {
    if (tempDir) await tempDir.cleanup();
    if (origHerdrEnv === undefined) delete process.env.HERDR_ENV;
    else process.env.HERDR_ENV = origHerdrEnv;
    if (origTmuxEnv === undefined) delete process.env.TMUX;
    else process.env.TMUX = origTmuxEnv;
    if (origRexBlock === undefined) delete process.env.REX_BLOCK;
    else process.env.REX_BLOCK = origRexBlock;
  });

  async function setupWorkspaceWithApps(): Promise<{
    hubPath: string;
    fs: MockFileSystemBackend["fs"];
    config: MockConfigBackend["config"];
  }> {
    tempDir = await createTempDir();
    const hubPath = join(tempDir.path, "ws");
    const { fs } = createMockFileSystemBackend();
    const { config } = createMockConfigBackend();
    const initCmd = makeInitCommand(fs, config);
    await initCmd.run!({ args: { path: hubPath } } as any);

    const { git } = createMockGitBackend();
    const addCmd = makeAddCommand(git, fs, config);
    await addCmd.run!({
      args: { repoNameOrUrl: "https://github.com/org/app1", name: "app1", hub: hubPath },
    } as any);
    await addCmd.run!({
      args: { repoNameOrUrl: "https://github.com/org/app2", name: "app2", hub: hubPath },
    } as any);

    return { hubPath, fs, config };
  }

  test("creates a dedicated workspace with a renamed root tab plus one tab per app", async () => {
    const { hubPath, fs, config } = await setupWorkspaceWithApps();
    process.env.HERDR_ENV = "1";
    delete process.env.TMUX;

    const { runHerdrTui, calls } = captureHerdrTui();
    const openCmd = makeOpenCommand(runHerdrTui, fs, config, unusedTmux, unusedAttach, unusedRex);

    await withCapturedConsole(() =>
      openCmd.run!({ args: { hub: hubPath } } as any)
    );

    const mainPath = join(hubPath, "main");
    // Looks up existing workspaces, finds none, creates a new labeled workspace.
    expect(calls[0]).toEqual(["workspace", "list"]);
    expect(calls[1]).toEqual([
      "workspace", "create", "--cwd", mainPath, "--label", "main", "--focus",
    ]);
    // Renames the workspace's initial tab to the workspace name.
    expect(calls[2]).toEqual(["tab", "rename", "wNEW:t1", "main"]);
    // One tab per app, scoped to the new workspace, without stealing focus.
    expect(calls[3]).toEqual([
      "tab", "create", "--workspace", "wNEW", "--cwd", join(mainPath, "app1"), "--label", "app1", "--no-focus",
    ]);
    expect(calls[4]).toEqual([
      "tab", "create", "--workspace", "wNEW", "--cwd", join(mainPath, "app2"), "--label", "app2", "--no-focus",
    ]);
    expect(calls).toHaveLength(5);
  });

  test("focuses the existing workspace instead of recreating it", async () => {
    const { hubPath, fs, config } = await setupWorkspaceWithApps();
    process.env.HERDR_ENV = "1";
    delete process.env.TMUX;

    // A herdr-tui workspace labeled "main" already exists (id w0 from captureHerdrTui).
    const { runHerdrTui, calls } = captureHerdrTui(["main"]);
    const openCmd = makeOpenCommand(runHerdrTui, fs, config, unusedTmux, unusedAttach, unusedRex);

    await withCapturedConsole(() =>
      openCmd.run!({ args: { hub: hubPath } } as any)
    );

    expect(calls[0]).toEqual(["workspace", "list"]);
    expect(calls[1]).toEqual(["workspace", "focus", "w0"]);
    expect(calls).toHaveLength(2);
    // No workspace create / tab create when focusing an existing one.
    expect(calls.some((c) => c[0] === "workspace" && c[1] === "create")).toBe(false);
  });

  // Note: "exits without touching herdr-tui when HERDR_ENV is not set" (main) no
  // longer applies — tmux is now the fallback instead of an error; see the
  // "falls back to an interactive tmux attach..." test below.

  test("exits when the requested workspace does not exist", async () => {
    const { hubPath, fs, config } = await setupWorkspaceWithApps();
    process.env.HERDR_ENV = "1";
    delete process.env.TMUX;

    const { runHerdrTui, calls } = captureHerdrTui();
    const openCmd = makeOpenCommand(runHerdrTui, fs, config, unusedTmux, unusedAttach, unusedRex);

    await expectsExit(() =>
      openCmd.run!({ args: { group: "does-not-exist", hub: hubPath } } as any)
    );
    expect(calls).toHaveLength(0);
  });

  test("creates a tmux session with a root window plus one window per app, already attached", async () => {
    const { hubPath, fs, config } = await setupWorkspaceWithApps();
    delete process.env.HERDR_ENV;
    process.env.TMUX = "/tmp/tmux-1000/default,12345,0";

    const { runTmux, calls } = captureTmux(false);
    const openCmd = makeOpenCommand(unusedHerdrTui, fs, config, runTmux, unusedAttach, unusedRex);

    await withCapturedConsole(() =>
      openCmd.run!({ args: { hub: hubPath } } as any)
    );

    const mainPath = join(hubPath, "main");
    expect(calls[0]).toEqual(["has-session", "-t", "main"]);
    expect(calls[1]).toEqual(["new-session", "-d", "-s", "main", "-n", "main", "-c", mainPath]);
    expect(calls[2]).toEqual(["new-window", "-t", "main:", "-n", "app1", "-c", join(mainPath, "app1")]);
    expect(calls[3]).toEqual(["new-window", "-t", "main:", "-n", "app2", "-c", join(mainPath, "app2")]);
    expect(calls[4]).toEqual(["select-window", "-t", "main:main"]);
    // Already inside a tmux client — a quick switch-client, no interactive attach.
    expect(calls[5]).toEqual(["switch-client", "-t", "main"]);
    expect(calls).toHaveLength(6);
  });

  test("switches to the existing tmux session instead of recreating it, already attached", async () => {
    const { hubPath, fs, config } = await setupWorkspaceWithApps();
    delete process.env.HERDR_ENV;
    process.env.TMUX = "/tmp/tmux-1000/default,12345,0";

    const { runTmux, calls } = captureTmux(true);
    const openCmd = makeOpenCommand(unusedHerdrTui, fs, config, runTmux, unusedAttach, unusedRex);

    await withCapturedConsole(() =>
      openCmd.run!({ args: { hub: hubPath } } as any)
    );

    expect(calls[0]).toEqual(["has-session", "-t", "main"]);
    expect(calls[1]).toEqual(["switch-client", "-t", "main"]);
    expect(calls).toHaveLength(2);
    expect(calls.some((c) => c[0] === "new-session")).toBe(false);
  });

  test("falls back to an interactive tmux attach from a plain terminal (no herdr-tui, no tmux client)", async () => {
    const { hubPath, fs, config } = await setupWorkspaceWithApps();
    delete process.env.HERDR_ENV;
    delete process.env.TMUX;

    const { runTmux, calls } = captureTmux(false);
    const { attachTmux, calls: attachCalls } = captureAttach(0);
    const openCmd = makeOpenCommand(unusedHerdrTui, fs, config, runTmux, attachTmux, unusedRex);

    await expectsExit(() => openCmd.run!({ args: { hub: hubPath } } as any), 0);

    const mainPath = join(hubPath, "main");
    expect(calls[0]).toEqual(["has-session", "-t", "main"]);
    expect(calls[1]).toEqual(["new-session", "-d", "-s", "main", "-n", "main", "-c", mainPath]);
    expect(calls[2]).toEqual(["new-window", "-t", "main:", "-n", "app1", "-c", join(mainPath, "app1")]);
    expect(calls[3]).toEqual(["new-window", "-t", "main:", "-n", "app2", "-c", join(mainPath, "app2")]);
    expect(calls[4]).toEqual(["select-window", "-t", "main:main"]);
    // No client attached yet — hands off to an interactive attach instead of switch-client.
    expect(calls.some((c) => c[0] === "switch-client")).toBe(false);
    expect(calls).toHaveLength(5);
    expect(attachCalls).toEqual(["main"]);
  });

  test("attaches straight to an existing session from a plain terminal", async () => {
    const { hubPath, fs, config } = await setupWorkspaceWithApps();
    delete process.env.HERDR_ENV;
    delete process.env.TMUX;

    const { runTmux, calls } = captureTmux(true);
    const { attachTmux, calls: attachCalls } = captureAttach(0);
    const openCmd = makeOpenCommand(unusedHerdrTui, fs, config, runTmux, attachTmux, unusedRex);

    await expectsExit(() => openCmd.run!({ args: { hub: hubPath } } as any), 0);

    expect(calls).toEqual([["has-session", "-t", "main"]]);
    expect(attachCalls).toEqual(["main"]);
  });

  test("--tmux forces the tmux backend from inside herdr-tui, creating the session without attaching", async () => {
    const { hubPath, fs, config } = await setupWorkspaceWithApps();
    process.env.HERDR_ENV = "1";
    delete process.env.TMUX;

    const { runTmux, calls } = captureTmux(false);
    const openCmd = makeOpenCommand(unusedHerdrTui, fs, config, runTmux, unusedAttach, unusedRex);

    await withCapturedConsole(() =>
      openCmd.run!({ args: { hub: hubPath, tmux: true } } as any)
    );

    const mainPath = join(hubPath, "main");
    expect(calls[0]).toEqual(["has-session", "-t", "main"]);
    expect(calls[1]).toEqual(["new-session", "-d", "-s", "main", "-n", "main", "-c", mainPath]);
    expect(calls[2]).toEqual(["new-window", "-t", "main:", "-n", "app1", "-c", join(mainPath, "app1")]);
    expect(calls[3]).toEqual(["new-window", "-t", "main:", "-n", "app2", "-c", join(mainPath, "app2")]);
    expect(calls[4]).toEqual(["select-window", "-t", "main:main"]);
    // No switch-client (no client attached) and no attach (never leave herdr-tui's own pane).
    expect(calls.some((c) => c[0] === "switch-client")).toBe(false);
    expect(calls).toHaveLength(5);
  });

  test("--tmux from inside herdr-tui with an existing session just leaves it running", async () => {
    const { hubPath, fs, config } = await setupWorkspaceWithApps();
    process.env.HERDR_ENV = "1";
    delete process.env.TMUX;

    const { runTmux, calls } = captureTmux(true);
    const openCmd = makeOpenCommand(unusedHerdrTui, fs, config, runTmux, unusedAttach, unusedRex);

    await withCapturedConsole(() =>
      openCmd.run!({ args: { hub: hubPath, tmux: true } } as any)
    );

    expect(calls).toEqual([["has-session", "-t", "main"]]);
  });

  test("--tmux with an attached tmux client still switches, even inside herdr-tui", async () => {
    const { hubPath, fs, config } = await setupWorkspaceWithApps();
    process.env.HERDR_ENV = "1";
    process.env.TMUX = "/tmp/tmux-1000/default,12345,0";

    const { runTmux, calls } = captureTmux(true);
    const openCmd = makeOpenCommand(unusedHerdrTui, fs, config, runTmux, unusedAttach, unusedRex);

    await withCapturedConsole(() =>
      openCmd.run!({ args: { hub: hubPath, tmux: true } } as any)
    );

    expect(calls).toEqual([
      ["has-session", "-t", "main"],
      ["switch-client", "-t", "main"],
    ]);
  });
  test("inside Rex, creates a labeled session with a root window plus one window per app and switches the app to it", async () => {
    const { hubPath, fs, config } = await setupWorkspaceWithApps();
    delete process.env.HERDR_ENV;
    delete process.env.TMUX;
    process.env.REX_BLOCK = "block:mine";

    const { runRex, calls } = captureRex();
    const openCmd = makeOpenCommand(unusedHerdrTui, fs, config, unusedTmux, unusedAttach, runRex);

    await withCapturedConsole(() => openCmd.run!({ args: { hub: hubPath } } as any));

    const mainPath = join(hubPath, "main");
    expect(calls).toEqual([
      ["ls", "--json"],
      ["new", "main", "-c", mainPath, "--window", "main", "--json"],
      ["window", "new", "-s", "sNEW", "app1", "-c", join(mainPath, "app1"), "--focus=false", "--json"],
      ["window", "new", "-s", "sNEW", "app2", "-c", join(mainPath, "app2"), "--focus=false", "--json"],
      ["client", "ls", "--json", "-s", "block:mine"],
      ["-C", "client:app", "do", "session.select", "session_id=sNEW", "window_id=wROOT"],
    ]);
  });

  test("inside Rex, switches to an existing session with the workspace's label instead of recreating it", async () => {
    const { hubPath, fs, config } = await setupWorkspaceWithApps();
    delete process.env.HERDR_ENV;
    delete process.env.TMUX;
    process.env.REX_BLOCK = "block:mine";

    const { runRex, calls } = captureRex(["other", "main"]);
    const openCmd = makeOpenCommand(unusedHerdrTui, fs, config, unusedTmux, unusedAttach, runRex);

    await withCapturedConsole(() => openCmd.run!({ args: { hub: hubPath } } as any));

    expect(calls).toEqual([
      ["ls", "--json"],
      ["client", "ls", "--json", "-s", "block:mine"],
      ["-C", "client:app", "do", "session.select", "session_id=s1"],
    ]);
  });

  test("inside Rex with no Rex app showing the terminal, keeps the session and warns", async () => {
    const { hubPath, fs, config } = await setupWorkspaceWithApps();
    delete process.env.HERDR_ENV;
    delete process.env.TMUX;
    process.env.REX_BLOCK = "block:mine";

    const { runRex, calls } = captureRex(["main"], { appClients: [] });
    const openCmd = makeOpenCommand(unusedHerdrTui, fs, config, unusedTmux, unusedAttach, runRex);

    const output = await withCapturedConsole(() => openCmd.run!({ args: { hub: hubPath } } as any));

    expect(calls.some((c) => c.includes("session.select"))).toBe(false);
    expect(JSON.stringify(output)).toContain("No Rex app");
  });

  test("--tmux forces tmux inside a Rex terminal", async () => {
    const { hubPath, fs, config } = await setupWorkspaceWithApps();
    delete process.env.HERDR_ENV;
    delete process.env.TMUX;
    process.env.REX_BLOCK = "block:mine";

    const { runTmux, calls } = captureTmux(true);
    const { attachTmux, calls: attachCalls } = captureAttach(0);
    const openCmd = makeOpenCommand(unusedHerdrTui, fs, config, runTmux, attachTmux, unusedRex);

    await expectsExit(() => openCmd.run!({ args: { hub: hubPath, tmux: true } } as any), 0);

    expect(calls).toEqual([["has-session", "-t", "main"]]);
    expect(attachCalls).toEqual(["main"]);
  });

  test("inside Rex, keeps the session and warns when the app won't switch (Remote Control off)", async () => {
    const { hubPath, fs, config } = await setupWorkspaceWithApps();
    delete process.env.HERDR_ENV;
    delete process.env.TMUX;
    process.env.REX_BLOCK = "block:mine";

    const { runRex, calls } = captureRex([], { selectFails: true });
    const openCmd = makeOpenCommand(unusedHerdrTui, fs, config, unusedTmux, unusedAttach, runRex);

    const output = await withCapturedConsole(() => openCmd.run!({ args: { hub: hubPath } } as any));

    expect(calls.some((c) => c[0] === "new")).toBe(true);
    expect(calls.at(-1)).toContain("session.select");
    expect(JSON.stringify(output)).toContain("Remote Control");
  });

  test("tmux running inside a Rex pane ($TMUX set) uses tmux, not Rex", async () => {
    const { hubPath, fs, config } = await setupWorkspaceWithApps();
    delete process.env.HERDR_ENV;
    process.env.TMUX = "/tmp/tmux-1000/default,12345,0";
    process.env.REX_BLOCK = "block:mine";

    const { runTmux, calls } = captureTmux(true);
    const openCmd = makeOpenCommand(unusedHerdrTui, fs, config, runTmux, unusedAttach, unusedRex);

    await withCapturedConsole(() => openCmd.run!({ args: { hub: hubPath } } as any));

    expect(calls).toEqual([
      ["has-session", "-t", "main"],
      ["switch-client", "-t", "main"],
    ]);
  });

  test("herdr-tui running inside Rex (HERDR_ENV=1) uses herdr-tui, not Rex", async () => {
    const { hubPath, fs, config } = await setupWorkspaceWithApps();
    process.env.HERDR_ENV = "1";
    delete process.env.TMUX;
    process.env.REX_BLOCK = "block:mine";

    const { runHerdrTui, calls } = captureHerdrTui(["main"]);
    const openCmd = makeOpenCommand(runHerdrTui, fs, config, unusedTmux, unusedAttach, unusedRex);

    await withCapturedConsole(() => openCmd.run!({ args: { hub: hubPath } } as any));

    expect(calls).toEqual([
      ["workspace", "list"],
      ["workspace", "focus", "w0"],
    ]);
  });
});
