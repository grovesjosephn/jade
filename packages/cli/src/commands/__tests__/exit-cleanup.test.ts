/**
 * What a command leaves behind when it's signalled or cancelled: exit codes,
 * signal handlers, child processes, and half-made changes.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { $ } from "bun";
import { spawn } from "node:child_process";
import { chmod } from "node:fs/promises";
import { join, resolve } from "node:path";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { makeExecCommand, execEffect, type ExecRunner } from "../exec.ts";
import { makeAddCommand } from "../add.ts";
import { makeForkCommand } from "../fork.ts";
import { makeImportCommand } from "../import.ts";
import { makeOpenCommand } from "../open.ts";
import { makeRemoveCommand } from "../remove.ts";
import { makeReviewCommand } from "../review.ts";
import { realMoveWorkBackend, type MoveWorkBackend } from "../../adapters/git-move-work.ts";
import { defaultAttachTmux } from "../../adapters/tmux.ts";
import { runJadeExit } from "../../runtime/runtime.ts";
import { createLocalGitRepo, expectsExit, withCapturedConsole } from "../../test/helpers.ts";
import { createHubFixture, type HubFixture } from "../../test/hub-fixture.ts";

let fx: HubFixture | undefined;

afterEach(async () => {
  await fx?.tempDir.cleanup();
  fx = undefined;
});

const listeners = () => [process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")];

const until = async (check: () => boolean | Promise<boolean>) => {
  for (let i = 0; i < 500; i++) {
    if (await check()) return;
    await Bun.sleep(10);
  }
  throw new Error("timed out");
};

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** A promise that resolves when `signal` aborts */
const aborted = (signal: AbortSignal) =>
  new Promise<void>((done) => (signal.aborted ? done() : signal.addEventListener("abort", () => done())));

describe("jade exec signals", () => {
  /** The signals jade would have ended by */
  let endedBy: string[] = [];
  beforeEach(() => {
    endedBy = [];
  });

  async function exec(runner: ExecRunner, args: Record<string, unknown> = {}) {
    const command = makeExecCommand(undefined, runner, (signal) => endedBy.push(signal));
    return command.run!({
      args: { hub: fx!.root, group: "main", parallel: false, ...args },
      rawArgs: ["--", "x"],
    } as any);
  }

  /** A runner whose first app behaves as `first`; records the apps run */
  function runnerThat(first: (signal: AbortSignal) => Promise<{ exitCode: number; signal?: string }>) {
    const ran: string[] = [];
    const runner: ExecRunner = async (_argv, opts) => {
      ran.push(opts.env.JADE_APP!);
      return ran.length === 1 ? first(opts.signal!) : { exitCode: 0 };
    };
    return { ran, runner };
  }

  test("Ctrl-C that ends the command stops the run and leaves no handlers", async () => {
    fx = await createHubFixture(["api", "web"]);
    const before = listeners();
    const { ran, runner } = runnerThat(async () => {
      process.emit("SIGINT");
      return { exitCode: 130, signal: "SIGINT" };
    });

    await withCapturedConsole(() => exec(runner));
    expect(endedBy).toEqual(["SIGINT"]);

    expect(ran).toEqual(["api"]);
    expect(listeners()).toEqual(before);
  });

  test("a command that handles Ctrl-C and exits 0 doesn't stop the run", async () => {
    fx = await createHubFixture(["api", "web"]);
    const { ran, runner } = runnerThat(async () => {
      process.emit("SIGINT");
      return { exitCode: 0 };
    });

    await withCapturedConsole(() => exec(runner));

    expect(ran).toEqual(["api", "web"]);
    expect(endedBy).toEqual([]);
  });

  test("SIGTERM is passed to the running command, then ends jade", async () => {
    fx = await createHubFixture(["api", "web"]);
    const { ran, runner } = runnerThat(async (signal) => {
      process.emit("SIGTERM");
      await aborted(signal);
      return { exitCode: 0 };
    });

    await withCapturedConsole(() => exec(runner));
    expect(endedBy).toEqual(["SIGTERM"]);

    expect(ran).toEqual(["api"]);
  });

  test("with --parallel a second Ctrl-C stops every command", async () => {
    fx = await createHubFixture(["api", "web"]);
    let stopped = 0;
    let started = 0;
    const runner: ExecRunner = async (_argv, opts) => {
      if (++started === 2) {
        process.emit("SIGINT");
        process.emit("SIGINT");
      }
      await aborted(opts.signal!);
      stopped++;
      return { exitCode: 143 };
    };

    await withCapturedConsole(() => exec(runner, { parallel: true }));
    expect(endedBy).toEqual(["SIGINT"]);

    expect(stopped).toBe(2);
  });

  test("a runner that throws still removes the handlers", async () => {
    fx = await createHubFixture(["api"]);
    const before = listeners();
    const runner: ExecRunner = async () => {
      throw new Error("boom");
    };

    await withCapturedConsole(async () => {
      await expect(exec(runner)).rejects.toThrow("boom");
    });

    expect(listeners()).toEqual(before);
  });

  test("cancelling the program waits for the command to be gone", async () => {
    fx = await createHubFixture(["api"]);
    const cancel = new AbortController();
    let settled = false;
    const runner: ExecRunner = async (_argv, opts) => {
      setTimeout(() => cancel.abort(), 0);
      await aborted(opts.signal!);
      await Bun.sleep(30);
      settled = true;
      return { exitCode: 143 };
    };

    let exit: Exit.Exit<unknown, unknown>;
    await withCapturedConsole(async () => {
      exit = await runJadeExit(execEffect({ hub: fx!.root, group: "main" }, ["--", "x"], runner), {
        signal: cancel.signal,
      });
    });

    expect(settled).toBe(true);
    expect(Exit.isFailure(exit!) && Cause.hasInterruptsOnly(exit!.cause)).toBe(true);
  });
});

// Real processes in their own group, so a signal to the group acts like Ctrl-C.
describe("jade exec with a real child", () => {
  const entry = resolve(import.meta.dir, "../../../index.ts");

  async function start() {
    fx = await createHubFixture(["api", "web"]);
    const pidFile = join(fx.tempDir.path, "pids");
    const child = spawn(
      process.execPath,
      [entry, "exec", "--hub", fx.root, "-g", "main", "--shell", "--", `echo $$ >> '${pidFile}'; exec sleep 30`],
      { detached: true, stdio: "ignore", env: { ...process.env, JADE_PLAIN: "1" } }
    );
    const exited = new Promise<string | number | null>((done) =>
      child.on("exit", (code, signal) => done(signal ?? code))
    );
    const pids = async () => {
      const text = await Bun.file(pidFile).text().catch(() => "");
      return text.split("\n").filter(Boolean).map(Number);
    };
    await until(async () => (await pids()).length === 1);
    return { jade: child.pid!, exited, pids };
  }

  test("Ctrl-C reaches the child; jade dies of it and runs no further app", async () => {
    const run = await start();
    process.kill(-run.jade, "SIGINT");
    expect(await run.exited).toBe("SIGINT");
    const pids = await run.pids();
    expect(pids).toHaveLength(1);
    expect(alive(pids[0]!)).toBe(false);
  });

  test("Ctrl-C stops a shell loop around jade, as it would around the child", async () => {
    fx = await createHubFixture(["api"]);
    const started = join(fx.tempDir.path, "started");
    const jade = `'${process.execPath}' '${entry}' exec --hub '${fx.root}' -g main --shell -- "touch '${started}'; exec sleep 30"`;
    const shell = spawn("bash", ["--noprofile", "--norc", "-c", `for i in 1 2; do ${jade} >/dev/null; echo next; done`], {
      detached: true,
      stdio: ["ignore", "pipe", "ignore"],
      env: { ...process.env, JADE_PLAIN: "1" },
    });
    let output = "";
    shell.stdout!.on("data", (chunk) => (output += chunk));
    const exited = new Promise<string | number | null>((done) =>
      shell.on("exit", (code, signal) => done(signal ?? code))
    );
    await until(() => Bun.file(started).exists());

    process.kill(-shell.pid!, "SIGINT");

    expect(await exited).toBe("SIGINT");
    expect(output).toBe("");
  });

  test("SIGTERM to jade alone stops the child too", async () => {
    const run = await start();
    process.kill(run.jade, "SIGTERM");
    expect(await run.exited).toBe("SIGTERM");
    const pids = await run.pids();
    expect(pids).toHaveLength(1);
    expect(alive(pids[0]!)).toBe(false);
  });
});

describe("jade open attach", () => {
  const saved = { TMUX: process.env.TMUX, HERDR_ENV: process.env.HERDR_ENV, REX_BLOCK: process.env.REX_BLOCK };
  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    delete process.env.TMUX_BIN_PATH;
  });

  function open(attach: (target: string, signal?: AbortSignal) => Promise<number>) {
    for (const key of Object.keys(saved)) delete process.env[key];
    const tmux = async () => ({ stdout: "", stderr: "", exitCode: 0 });
    const command = makeOpenCommand(undefined, undefined, undefined, tmux, attach);
    return command.run!({ args: { hub: fx!.root, group: "main", tmux: true } } as any);
  }

  test("jade exits with the tmux client's code", async () => {
    fx = await createHubFixture(["api"]);
    for (const code of [0, 7]) {
      await withCapturedConsole(() => expectsExit(() => open(async () => code), code));
    }
  });

  test("SIGINT is left to the client; SIGTERM stops it", async () => {
    fx = await createHubFixture(["api"]);
    const before = listeners();
    const seen: boolean[] = [];
    await withCapturedConsole(() =>
      expectsExit(
        () =>
          open(async (_target, signal) => {
            process.emit("SIGINT");
            seen.push(signal!.aborted);
            process.emit("SIGTERM");
            seen.push(signal!.aborted);
            return 1;
          }),
        1
      )
    );
    expect(seen).toEqual([false, true]);
    expect(listeners()).toEqual(before);
  });

  test("the real attacher kills its client when aborted", async () => {
    fx = await createHubFixture([]);
    const bin = join(fx.tempDir.path, "tmux");
    await Bun.write(bin, "#!/bin/sh\nexec sleep 30\n");
    await chmod(bin, 0o755);
    process.env.TMUX_BIN_PATH = bin;

    const stop = new AbortController();
    setTimeout(() => stop.abort(), 50);

    expect(await defaultAttachTmux("x", stop.signal)).not.toBe(0);
  });
});

describe("Ctrl-C part-way through a change", () => {
  test("add: a clone is cancelled, and nothing is registered", async () => {
    fx = await createHubFixture(["api"]);
    const git = fx.mock.git;
    git.cloneBare = async () => {
      process.emit("SIGINT");
      await Bun.sleep(50);
    };

    await withCapturedConsole(() =>
      expectsExit(
        () => makeAddCommand(git).run!({ args: { repoNameOrUrl: "https://github.com/org/web", hub: fx!.root } } as any),
        130
      )
    );

    expect(await Bun.file(join(fx.root, "jade.json")).text()).not.toContain('"web"');
  });

  test("add: once cloned, the app is registered before jade stops", async () => {
    fx = await createHubFixture(["api"]);
    const git = fx.mock.git;
    const worktreeAdd = git.worktreeAdd.bind(git);
    git.worktreeAdd = async (...args) => {
      process.emit("SIGINT");
      await Bun.sleep(20);
      return worktreeAdd(...args);
    };

    await withCapturedConsole(() =>
      expectsExit(
        () => makeAddCommand(git).run!({ args: { repoNameOrUrl: "https://github.com/org/web", hub: fx!.root } } as any),
        130
      )
    );

    expect(await Bun.file(join(fx.root, "jade.json")).text()).toContain('"web"');
  });

  test("import: the failure the signal causes still undoes the import", async () => {
    fx = await createHubFixture(["api"]);
    const git = fx.mock.git;
    let removed = "";
    git.inspectImportSource = async () => ({
      root: join(fx!.tempDir.path, "src"),
      branch: "main",
      defaultBranch: "main",
      head: "abc",
      dirty: false,
      hasSubmodules: false,
      remotes: [],
      problem: null,
      stashCount: 0,
      linkedWorktrees: [],
    });
    git.sourceHasBranch = async () => true;
    // The signal reaches git, which fails.
    git.importBare = async () => {
      process.emit("SIGINT");
      await Bun.sleep(20);
      throw new Error("git was interrupted");
    };
    const removeBareRepo = git.removeBareRepo.bind(git);
    git.removeBareRepo = async (path) => {
      await Bun.sleep(20);
      removed = path;
      await removeBareRepo(path);
    };

    let code: number | undefined;
    const origExit = process.exit;
    process.exit = ((c?: number) => {
      code = c ?? 0;
      throw new Error("exit");
    }) as typeof process.exit;
    try {
      await withCapturedConsole(async () => {
        await makeImportCommand(git).run!({ args: { path: "src", name: "web", hub: fx!.root } } as any).then(
          () => {},
          () => {}
        );
      });
    } finally {
      process.exit = origExit;
    }

    expect(removed).toBe(fx.barePath("web"));
    expect(code).toBe(1);
  });

  test("review: what was checked out is recorded, and no further app is started", async () => {
    fx = await createHubFixture(["api", "web"]);
    const git = fx.mock.git;
    const started: string[] = [];
    git.hasOrigin = async () => false;
    git.listBranches = async () => ["feat/JADE-1"];
    const worktreeAdd = git.worktreeAdd.bind(git);
    git.worktreeAdd = async (...args) => {
      started.push(args[0]);
      process.emit("SIGINT");
      await Bun.sleep(20);
      return worktreeAdd(...args);
    };

    await withCapturedConsole(() =>
      expectsExit(
        () => makeReviewCommand(git).run!({ args: { ticket: "JADE-1", hub: fx!.root, gh: false } } as any),
        130
      )
    );

    expect(started).toEqual([fx.barePath("api")]);
    const meta = await Bun.file(join(fx.root, "workspace", "JADE-1", ".jade-group.json")).json();
    expect(Object.keys(meta.branches)).toEqual(["api"]);
  });

  test("fork: interrupted while moving work, the work goes back to the source", async () => {
    const tmp = (fx = await createHubFixture([])).tempDir.path;
    const upstream = await createLocalGitRepo(join(tmp, "upstream"));
    const api = join(tmp, "code", "api");
    await $`git clone -q ${upstream} ${api}`.quiet();
    await $`git config user.email t@t && git config user.name T`.cwd(api).quiet();
    await Bun.write(join(api, "wip.txt"), "uncommitted\n");

    let applied = 0;
    const mover: MoveWorkBackend = {
      ...realMoveWorkBackend,
      async applyStash(checkout, stash) {
        // The signal reaches git while it applies the work in the new worktree.
        if (++applied === 1) {
          process.emit("SIGINT");
          await Bun.sleep(20);
          throw new Error("git was interrupted");
        }
        await realMoveWorkBackend.applyStash(checkout, stash);
      },
    };

    await withCapturedConsole(() =>
      expectsExit(
        () => makeForkCommand({ cwd: api, mover, requestCd: () => {} }).run!({ args: { name: "login" } } as any),
        130
      )
    );

    expect(applied).toBe(2);
    expect(await Bun.file(join(api, "wip.txt")).text()).toBe("uncommitted\n");
    expect((await $`git stash list`.cwd(api).quiet().text()).trim()).toBe("");
  });

  test("remove: the bare repo and its jade.json entry go together", async () => {
    fx = await createHubFixture(["api", "web"]);
    const git = fx.mock.git;
    let removed = false;
    git.removeBareRepo = async () => {
      process.emit("SIGINT");
      await Bun.sleep(20);
      removed = true;
    };

    await withCapturedConsole(() =>
      expectsExit(() => makeRemoveCommand(git).run!({ args: { name: "web", force: true, hub: fx!.root } } as any), 130)
    );

    expect(removed).toBe(true);
    expect(await Bun.file(join(fx.root, "jade.json")).text()).not.toContain('"web"');
  });
});
