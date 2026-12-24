/**
 * Where Promise code meets Effect programs: how a throw is classified at the
 * bridge, what handles it, and what the user or a Promise caller gets when
 * nothing does. docs/decisions/0003-effect-boundaries.md.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import { GitError } from "../../adapters/git-process.ts";
import { makeImportCommand } from "../../commands/import.ts";
import { makeReviewCommand } from "../../commands/review.ts";
import { makeUpdateCommand } from "../../commands/update.ts";
import { realConfigBackend } from "../../core/config-backend.ts";
import { requireHub } from "../../core/require-hub.ts";
import { resolveWorkspace } from "../../core/workspace.ts";
import { createLocalGitRepo, createTempDir, type TempDir, withCapturedConsole } from "../../test/helpers.ts";
import { createHubFixture, type HubFixture } from "../../test/hub-fixture.ts";
import { createMockGitBackend } from "../../test/mock-git-backend.ts";
import { CommandFailed } from "../errors.ts";
import { callResult, catchCall, fromPromise, mapCallError } from "../instrument.ts";
import { runCommand, runJade, runJadeExit } from "../runtime.ts";
import { Config, core, Files, Git, type JadeServices } from "../services.ts";

let dir: TempDir | undefined;
let fx: HubFixture | undefined;
afterEach(async () => {
  await dir?.cleanup();
  await fx?.tempDir.cleanup();
  dir = fx = undefined;
});

const gitError = new GitError(["fetch"], "/x", 128, "fatal: no");
const bug = new TypeError("x is not a function");
const throwing = (error: unknown) => async (): Promise<never> => {
  throw error;
};
/** The typed failure a program ends with */
async function failure<A, E>(program: Effect.Effect<A, E, JadeServices>, backends = {}) {
  const exit = await runJadeExit(program, { backends });
  return Exit.isFailure(exit) ? Option.getOrUndefined(Cause.findErrorOption(exit.cause)) : undefined;
}

describe("the bridge", () => {
  test("a git failure is ProcessFailed, from a service, core or a Promise body", async () => {
    const backends = { git: { ...createMockGitBackend().git, fetch: throwing(gitError) } };
    const expected = { _tag: "ProcessFailed", program: "git", exitCode: 128, cause: gitError };
    const service = Effect.flatMap(Git, (git) => git.fetch("/x"));
    expect(await failure(service, backends)).toMatchObject({ ...expected, service: "git", method: "fetch" });
    expect(await failure(core("work", (b) => b.git.fetch("/x")), backends)).toMatchObject({
      ...expected,
      service: "core",
      method: "work",
    });
    expect(await failure(fromPromise(throwing(gitError)))).toMatchObject(expected);
  });

  test("a bad jade.json is ConfigError, through the service or read deep inside core", async () => {
    dir = await createTempDir();
    const hub = dir.path;
    await Bun.write(join(hub, "jade.json"), "{ nope");
    expect(await failure(Effect.flatMap(Config, (c) => c.readConfig(hub)))).toMatchObject({ _tag: "ConfigError" });
    expect(await failure(core("resolveWorkspace", (b) => resolveWorkspace(hub, "main", b.fs)))).toMatchObject({
      _tag: "ConfigError",
      cause: expect.any(SyntaxError),
    });
  });

  test("a refused file operation is FileError with its code", async () => {
    dir = await createTempDir();
    const file = join(dir.path, "file");
    await Bun.write(file, "");
    const inside = join(file, "sub");
    expect(await failure(Effect.flatMap(Files, (fs) => fs.mkdirp(inside)))).toMatchObject({ _tag: "FileError", code: "ENOTDIR" });
    expect(await failure(core("work", (b) => b.fs.mkdirp(inside)))).toMatchObject({ _tag: "FileError", code: "ENOTDIR" });
  });

  test("anything else thrown is BackendError, and a message is redacted", async () => {
    const error = await failure(core("work", throwing(new Error("no https://me:token@h/x"))));
    expect(error).toMatchObject({ _tag: "BackendError", message: "no https://***@h/x" });
    expect(await failure(core("work", throwing("a string")))).toMatchObject({ _tag: "BackendError", cause: "a string" });
  });

  test("a bug is a defect, not a failure", async () => {
    for (const thrown of [bug, new ReferenceError("y"), new RangeError("z")]) {
      const git = { ...createMockGitBackend().git, fetch: throwing(thrown) };
      for (const program of [Effect.flatMap(Git, (g) => g.fetch("/x")), core("work", (b) => b.git.fetch("/x"))]) {
        const exit = await runJadeExit(program, { backends: { git } });
        expect(Exit.isFailure(exit) && [Cause.hasDies(exit.cause), Cause.squash(exit.cause)]).toEqual([true, thrown]);
      }
    }
  });

  test("not being in a hub is HubNotFound", async () => {
    dir = await createTempDir();
    expect(await failure(requireHub({}, dir.path))).toMatchObject({ _tag: "HubNotFound" });
  });
});

describe("handling a failed call", () => {
  const handled = catchCall((thrown) => Effect.succeed({ thrown }));

  test("a handler gets what was thrown, bugs included", async () => {
    for (const thrown of [gitError, bug, new Error("e"), "text"]) {
      expect(await runJade(handled(core("work", throwing(thrown))))).toEqual({ thrown });
      expect(await runJade(callResult(core("work", throwing(thrown))))).toEqual(Result.fail(thrown));
    }
    expect(await runJade(callResult(core("work", async () => 1)))).toEqual(Result.succeed(1));
  });

  test("other failures, defects of the program itself and interruption pass through", async () => {
    const refusal = new CommandFailed({ message: "no" });
    const mapped = mapCallError(() => new CommandFailed({ message: "mapped" }));
    for (const handle of [handled, callResult, mapped]) {
      expect(await runJadeExit(handle(Effect.fail(refusal)))).toEqual(Exit.fail(refusal));
      expect(await runJadeExit(handle(Effect.die(new TypeError("not a call"))))).toEqual(
        Exit.die(new TypeError("not a call"))
      );
      const exit = await runJadeExit(handle(Effect.interrupt));
      expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    }
  });
});

describe("a failure nothing handled", () => {
  /** How `runCommand` ends: rejected with, exited with, and what it printed */
  async function ending(program: Effect.Effect<void, never, JadeServices> | ReturnType<typeof fromPromise<void>>, name = "t") {
    const exit = process.exit;
    let exitCode: number | undefined;
    process.exit = ((code: number) => {
      exitCode = code;
      throw new Error("exit");
    }) as typeof process.exit;
    let rejected: unknown;
    try {
      const printed = await withCapturedConsole(async () => {
        await runCommand(program, { name }).catch((error) => (rejected = error));
      });
      return { rejected, exitCode, printed };
    } finally {
      process.exit = exit;
    }
  }

  test("runCommand rethrows the original error for citty to print, and prints nothing itself", async () => {
    for (const thrown of [gitError, new SyntaxError("JSON Parse error"), new Error("e"), bug]) {
      expect(await ending(fromPromise(throwing(thrown)))).toEqual({ rejected: thrown, exitCode: undefined, printed: [] });
    }
  });

  test("runJade rejects with the original error; runJadeExit keeps the type", async () => {
    const program = core("work", throwing(gitError));
    await expect(runJade(program)).rejects.toBe(gitError);
    expect(await failure(program)).toMatchObject({ _tag: "ProcessFailed" });
  });

  test("jade_error_total says what kind it was", async () => {
    const eacces = Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    const thrown = { ProcessFailed: gitError, ConfigError: new SyntaxError("x"), FileError: eacces, BackendError: new Error("e"), Defect: bug };
    for (const error of Object.values(thrown)) await ending(fromPromise(throwing(error)), "tag-test");
    const tags = (await Effect.runPromise(Metric.snapshot))
      .filter((m) => m.id === "jade_error_total" && m.attributes?.command === "tag-test")
      .map((m) => m.attributes?.tag);
    expect(tags.sort()).toEqual(Object.keys(thrown).sort());
  });
});

describe("commands swallow nothing new, and still clean up", () => {
  test("`update` goes on to the next app when hasOrigin or a pull fails, bug or not", async () => {
    fx = await createHubFixture(["api", "web"]);
    const run = (over: object) =>
      makeUpdateCommand({ ...fx!.mock.git, ...over }).run!({ args: { hub: fx!.root } } as any);
    for (const thrown of [gitError, bug]) {
      const inspected: string[] = [];
      const hasOrigin = async (path: string) => {
        inspected.push(path);
        throw thrown;
      };
      const printed = await withCapturedConsole(() => run({ hasOrigin }) as Promise<void>);
      expect(inspected).toHaveLength(2);
      expect(printed.join("\n")).toContain("2 failed");
      const pulled: string[] = [];
      const pullFF = async (path: string) => {
        pulled.push(path);
        throw thrown;
      };
      await withCapturedConsole(() => run({ hasOrigin: async () => true, pullFF }) as Promise<void>);
      expect(pulled).toHaveLength(2);
    }
  });

  test("an import that fails, or hits a bug, is undone", async () => {
    fx = await createHubFixture(["api"]);
    const source = join(fx.tempDir.path, "lib");
    await createLocalGitRepo(source);
    for (const thrown of [gitError, bug]) {
      const git = {
        ...fx.mock.git,
        inspectImportSource: (await import("../../adapters/git-backend.ts")).realGitBackend.inspectImportSource,
        sourceHasBranch: async (_: string, branch: string) => branch === "main",
        importBare: async (_: string, bare: string) => void (await Bun.write(join(bare, "HEAD"), "x")),
        worktreeAdd: throwing(thrown),
        removeBareRepo: async (bare: string) => void (await Bun.$`rm -rf ${bare}`),
      };
      const exit = process.exit;
      process.exit = (() => {
        throw new Error("exit");
      }) as typeof process.exit;
      try {
        const run = () => makeImportCommand(git).run!({ args: { path: source, branch: "main", hub: fx!.root } } as any) as Promise<void>;
        await expect(withCapturedConsole(run)).rejects.toThrow("exit");
      } finally {
        process.exit = exit;
      }
      expect(await Bun.file(join(fx.root, ".bare", "lib", "HEAD")).exists()).toBe(false);
      expect(await readFile(join(fx.root, "jade.json"), "utf8")).not.toContain("lib");
    }
  });

  test("a bad jade.json ends `review` with the parse error, before anything is made", async () => {
    fx = await createHubFixture(["api"]);
    const parse = new SyntaxError("JSON Parse error");
    const config = { ...realConfigBackend, readConfig: throwing(parse) };
    const run = () =>
      makeReviewCommand(fx!.mock.git, undefined, config).run!({ args: { ticket: "T-1", hub: fx!.root } } as any) as Promise<void>;
    await expect(withCapturedConsole(run)).rejects.toBe(parse);
    expect(await Bun.file(join(fx.root, "workspace", "T-1")).exists()).toBe(false);
  });
});
