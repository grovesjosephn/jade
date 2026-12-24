import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Metric from "effect/Metric";
import * as Tracer from "effect/Tracer";
import { gitDeleteBranch, gitHasLocalBranch } from "../../adapters/git/refs.ts";
import { gitHasOrigin } from "../../adapters/git/remotes.ts";
import { gitWorktreeAdd } from "../../adapters/git/worktrees.ts";
import { classifyRepo, realGitDiscoveryBackend } from "../../adapters/git/discovery.ts";
import { GitError, realGitProcessRunner } from "../../adapters/git/process.ts";
import { exits, exitSaying, runProcess } from "../../adapters/process.ts";
import { collectApps } from "../../core/health.ts";
import { realFileSystemBackend } from "../../adapters/fs-backend.ts";
import type { GitBackend } from "../../adapters/git/backend.ts";
import { doctorEffect } from "../../commands/doctor.ts";
import { workspaceNewEffect } from "../../commands/workspace/new.ts";
import { createLocalGitRepo, createTempDir, type TempDir } from "../../test/helpers.ts";
import { createHubFixture, type HubFixture } from "../../test/hub-fixture.ts";
import { createMockGitBackend } from "../../test/mock-git-backend.ts";
import { CommandFailed } from "../errors.ts";
import type { LogSink } from "../observability.ts";
import { loggingLayer } from "../observability.ts";
import { inWork, withWork } from "../run-context.ts";
import { fromPromise, observeRun, runCommand, runJade, runJadeExit } from "../runtime.ts";
import { core, type JadeBackends, type JadeServices } from "../services.ts";

type Line = Record<string, unknown>;

/** Run a program as command `t`, keeping its log lines and spans */
async function observe<A, E>(
  program: Effect.Effect<A, E, JadeServices>,
  options: { level?: "Debug" | "Warn"; name?: string; backends?: JadeBackends } = {}
) {
  const lines: Line[] = [];
  const spans: Tracer.NativeSpan[] = [];
  const sink: LogSink = (line) => void lines.push(JSON.parse(line));
  const tracer = Tracer.make({
    span(spanOptions) {
      const span = new Tracer.NativeSpan(spanOptions);
      spans.push(span);
      return span;
    },
  });
  const exit = await runJadeExit(
    observeRun(options.name ?? "t", program).pipe(
      Effect.provide(loggingLayer(options.level ?? "Debug", sink)),
      Effect.withTracer(tracer)
    ),
    { backends: options.backends, env: {} }
  );
  return { exit, lines, spans };
}

const failed = (span: Tracer.NativeSpan) => span.status._tag === "Ended" && Exit.isFailure(span.status.exit);
const processSpans = (spans: Tracer.NativeSpan[]) => spans.filter((s) => s.name.startsWith("process."));
/** A program that finishes later the shorter its app's name, so parallel runs overlap */
const nap = (app: string) => runProcess("sh", ["-c", `sleep ${0.09 - app.length * 0.02}; exit ${app.length}`]);

describe("app and workspace", () => {
  let fx: HubFixture | undefined;
  afterEach(async () => {
    await fx?.tempDir.cleanup();
    fx = undefined;
  });

  const apps = ["a", "bb", "ccc"];
  /** exit code = name length, so a line shows which app really ran it */
  const attributed = (lines: Line[]) =>
    lines.filter((l) => l.program === "sh").map((l) => [l.app, l.workspace, l.exit_code]).sort();
  const expected = apps.map((app) => [app, "ws", app.length]);

  test("parallel Effects each keep their own", async () => {
    const { lines, spans } = await observe(
      Effect.forEach(apps, (app) => fromPromise(() => nap(app)).pipe(withWork({ app })), {
        concurrency: "unbounded",
      }).pipe(withWork({ workspace: "ws" }))
    );
    expect(attributed(lines)).toEqual(expected);
    expect(
      processSpans(spans).map((s) => ["jade.app", "jade.workspace", "process.exit_code"].map((k) => s.attributes.get(k))).sort()
    ).toEqual(expected);
  });

  test("so do parallel Promises, through an instrumented backend", async () => {
    const mock = createMockGitBackend();
    mock.git.currentBranch = async (path) => (await nap(path)).stdout;
    const { lines, spans } = await observe(
      Effect.gen(function* () {
        yield* core("inCore", (b) =>
          inWork({ workspace: "ws" }, () =>
            Promise.all(apps.map((app) => inWork({ app }, () => b.git.currentBranch(app))))
          )
        );
        yield* fromPromise(() => runProcess("true", []));
      }),
      { backends: { git: mock.git } }
    );
    expect(attributed(lines)).toEqual(expected);
    const backendSpans = spans.filter((s) => s.name === "git.currentBranch");
    expect(backendSpans.map((s) => [s.attributes.get("jade.app"), s.attributes.get("jade.workspace")]).sort()).toEqual(
      apps.map((app) => [app, "ws"])
    );
    // It ends with the call it was for.
    const after = lines.find((l) => l.program === "true")!;
    expect(after.app).toBeUndefined();
    expect(after.workspace).toBeUndefined();
  });

  test("work set on an Effect reaches Promise code, and an inner app wins", async () => {
    const { lines } = await observe(
      fromPromise(async () => {
        await runProcess("true", []);
        await inWork({ app: "inner" }, () => runProcess("true", []));
      }).pipe(withWork({ app: "outer", workspace: "ws" }))
    );
    expect(lines.filter((l) => l.program).map((l) => [l.app, l.workspace])).toEqual([
      ["outer", "ws"],
      ["inner", "ws"],
    ]);
  });

  test("collectApps (status and doctor) attributes every git call to its app", async () => {
    const mock = createMockGitBackend();
    mock.git.status = async (path) => {
      await runProcess("true", [path]);
      return { staged: 0, unstaged: 0, untracked: 0 };
    };
    const workspace = {
      name: "ws",
      path: "/hub/workspace/ws",
      isMain: false,
      exists: true,
      apps: apps.map((name) => ({ name, path: `/hub/workspace/ws/${name}`, present: true, repoPath: `/hub/.bare/${name}` })),
    };
    const { exit, spans } = await observe(
      core("collectApps", (b) => collectApps("/hub", workspace, b.git, realFileSystemBackend, { version: "1", apps: [] }, null, true)),
      { backends: { git: mock.git } }
    );
    expect(Exit.isSuccess(exit)).toBe(true);
    const calls = spans.filter((s) => s.name.startsWith("git.") || s.name === "process.true");
    expect(calls.length).toBeGreaterThan(apps.length * 3);
    expect(calls.every((s) => apps.includes(s.attributes.get("jade.app") as string))).toBe(true);
    expect(calls.every((s) => s.attributes.get("jade.workspace") === "ws")).toBe(true);
  });

  test("doctor's repairs and new's recovery attribute every git call to its app", async () => {
    fx = await createHubFixture(["api", "web"]);
    for (const app of ["api", "web"]) fx.mock.getState(fx.barePath(app))!.worktrees.set(fx.appPath("main", app), "HEAD");
    const worktreeAdd: GitBackend["worktreeAdd"] = async (...args) => {
      await fx!.mock.git.worktreeAdd(...args);
      throw new Error("after adding");
    };
    const { spans } = await observe(
      Effect.gen(function* () {
        const report = yield* doctorEffect({ hub: fx!.root, name: "main" });
        expect(report.entries.map((e) => e.outcome.status)).toEqual(["fixed", "fixed"]);
        yield* Effect.flip(workspaceNewEffect({ hub: fx!.root, name: "feat", all: true }));
      }),
      { backends: { git: { ...fx.mock.git, worktreeAdd } } }
    );
    const calls = spans.filter((s) => s.name.startsWith("git."));
    for (const name of ["git.checkoutHazard", "git.checkout", "git.worktreeAdd", "git.worktreeList"]) {
      const mine = calls.filter((s) => s.name === name).map((s) => s.attributes.get("jade.app"));
      expect([...new Set(mine)].sort()).toEqual(["api", "web"]);
    }
    for (const span of calls) {
      expect(span.attributes.get("jade.app")).toBeString();
      expect(span.attributes.get("jade.workspace")).toBeOneOf(["main", "feat"]);
    }
  });

  test("outside a run, inWork only calls the function", async () => {
    expect(await inWork({ app: "a" }, () => runProcess("sh", ["-c", "exit 4"]))).toMatchObject({ exitCode: 4 });
  });
});

describe("expected and unexpected exits", () => {
  const sh = (script: string, expected?: Parameters<typeof runProcess>[2]) =>
    fromPromise(() => runProcess("sh", ["-c", script], expected));

  test("a declared answer is a debug line and an OK span; the result is unchanged", async () => {
    const { exit, lines, spans } = await observe(sh("echo out; exit 1", { expected: exits(1) }));
    expect(Exit.isSuccess(exit) && exit.value).toEqual({ stdout: "out\n", stderr: "", exitCode: 1 });
    expect(lines[0]).toMatchObject({ level: "debug", outcome: "expected_nonzero", exit_code: 1 });
    expect(failed(processSpans(spans)[0]!)).toBe(false);
    expect(lines.at(-1)).toMatchObject({ processes: 1, unexpected_failures: 0 });
  });

  test("any other code is a warning and an error span; the caller still gets the result", async () => {
    const { exit, lines, spans } = await observe(sh("echo why >&2; exit 128", { expected: exits(1) }));
    expect(Exit.isSuccess(exit) && exit.value).toEqual({ stdout: "", stderr: "why\n", exitCode: 128 });
    expect(lines[0]).toMatchObject({ level: "warn", outcome: "nonzero", exit_code: 128 });
    expect(failed(processSpans(spans)[0]!)).toBe(true);
    expect(lines.at(-1)).toMatchObject({ outcome: "ok", processes: 1, unexpected_failures: 1 });
  });

  test("a program that can't start is a warning too", async () => {
    const { lines, spans } = await observe(fromPromise(() => runProcess("/no/such/program", [])));
    expect(lines[0]).toMatchObject({ level: "warn", outcome: "spawn_failed", exit_code: 127 });
    expect(failed(processSpans(spans)[0]!)).toBe(true);
  });

  test("exitSaying needs both the code and the words", () => {
    const expected = exitSaying(128, /not found/);
    expect(expected({ stdout: "", stderr: "it was not found", exitCode: 128 })).toBe(true);
    expect(expected({ stdout: "", stderr: "it was not found", exitCode: 1 })).toBe(false);
    expect(expected({ stdout: "", stderr: "disk full", exitCode: 128 })).toBe(false);
  });

  describe("jade's git calls", () => {
    let temp: TempDir;
    let repo: string;
    beforeAll(async () => {
      temp = await createTempDir();
      repo = await createLocalGitRepo(join(temp.path, "repo"));
    });
    afterAll(() => temp.cleanup());

    /** Outcomes of the git processes `fn` runs, at the level a JADE_LOG_LEVEL=warn user has */
    async function outcomes(fn: () => Promise<unknown>) {
      const { lines } = await observe(fromPromise(fn));
      return lines.filter((l) => l.program === "git").map((l) => `${l.subcommand} ${l.outcome}`);
    }
    const warnings = async (fn: () => Promise<unknown>) => (await observe(fromPromise(fn), { level: "Warn" })).lines;

    test("questions answered no are expected", async () => {
      expect(await outcomes(() => gitHasOrigin(repo))).toEqual(["config expected_nonzero"]);
      expect(await outcomes(() => gitHasLocalBranch(repo, "absent"))).toEqual(["show-ref expected_nonzero"]);
      expect(await warnings(() => realGitDiscoveryBackend.defaultBranch(repo))).toEqual([]);
      await mkdir(join(temp.path, "plain"));
      expect(await outcomes(() => classifyRepo(join(temp.path, "plain")))).toEqual(["rev-parse expected_nonzero"]);
    });

    test("a worktree of a local-only repo is made without a warning", async () => {
      await realGitProcessRunner.run(["branch", "local-only"], { cwd: repo });
      expect(await warnings(() => gitWorktreeAdd(repo, join(temp.path, "wt"), "local-only"))).toEqual([]);
    });

    test("the same questions in a broken repo are not", async () => {
      const gone = join(temp.path, "plain");
      await mkdir(gone, { recursive: true });
      expect(await outcomes(() => gitHasLocalBranch(gone, "main"))).toEqual(["show-ref nonzero"]);
      const broken = join(temp.path, "broken");
      await mkdir(broken);
      await Bun.write(join(broken, ".git"), "gitdir: /no/such/repo\n");
      expect(await outcomes(() => classifyRepo(broken))).toEqual(["rev-parse nonzero"]);
      await rm(broken, { recursive: true });
    });

    test("branch -d refusing an unmerged branch is expected, and still throws; a missing branch isn't", async () => {
      const git = (...args: string[]) => realGitProcessRunner.run(args, { cwd: repo });
      await git("checkout", "-q", "-b", "unmerged");
      await git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "x");
      await git("checkout", "-q", "-");
      const deleting = (branch: string) => async () =>
        expect(await gitDeleteBranch(repo, branch).catch((e) => e)).toBeInstanceOf(GitError);
      expect(await outcomes(deleting("unmerged"))).toEqual(["branch expected_nonzero"]);
      expect(await outcomes(deleting("absent"))).toEqual(["branch nonzero"]);
    });
  });
});

describe("metrics", () => {
  const snapshotOf = (command: string) =>
    Effect.runPromise(Metric.snapshot).then((all) => all.filter((m) => m.attributes?.command === command));

  test("command, process and error metrics carry their labels, never an app or workspace", async () => {
    await observe(
      Effect.gen(function* () {
        yield* fromPromise(() => runProcess("sh", ["-c", "exit 1"], { expected: exits(1) }));
        yield* fromPromise(() => runProcess("sh", ["-c", "exit 1"]));
        yield* fromPromise(() => runProcess("/no/such/program", []));
        yield* fromPromise(() => runProcess("git", ["--version"]));
        return yield* new CommandFailed({ message: "no" });
      }).pipe(withWork({ app: "secret-app", workspace: "secret-ws" })),
      { name: "metrics-test" }
    );
    await observe(Effect.die(new Error("boom")), { name: "metrics-test" });

    const mine = await snapshotOf("metrics-test");
    const counts = (id: string) =>
      mine.filter((m) => m.id === id).map((m) => {
        const { command: _, ...labels } = m.attributes as Record<string, string>;
        return [labels, Number((m.state as { count: number }).count)] as const;
      });
    expect(counts("jade_command_duration_ms")).toHaveLength(2);
    expect(counts("jade_command_duration_ms")).toContainEqual([{ outcome: "failed" }, 1]);
    expect(counts("jade_command_duration_ms")).toContainEqual([{ outcome: "error" }, 1]);
    const processes = counts("jade_process_total");
    expect(processes).toHaveLength(4);
    for (const labels of [
      { program: "other", subcommand: "other", outcome: "expected_nonzero" },
      { program: "other", subcommand: "other", outcome: "nonzero" },
      { program: "other", subcommand: "other", outcome: "spawn_failed" },
      { program: "git", subcommand: "other", outcome: "ok" },
    ]) expect(processes).toContainEqual([labels, 1]);
    const errors = counts("jade_error_total");
    expect(errors).toHaveLength(4);
    for (const tag of ["UnexpectedExit", "SpawnFailed", "CommandFailed", "Defect"]) expect(errors).toContainEqual([{ tag }, 1]);

    const all = await Effect.runPromise(Metric.snapshot);
    expect(JSON.stringify(all.map((m) => m.attributes))).not.toContain("secret-");
    const durations = all.filter((m) => m.id === "jade_process_duration_ms");
    expect(durations.every((m) => Object.keys(m.attributes ?? {}).sort().join() === "program,subcommand")).toBe(true);
  });

  test("the command finished line sums up the processes", async () => {
    const { lines } = await observe(
      fromPromise(() => Promise.all([0, 1].map((code) => runProcess("sh", ["-c", `sleep 0.05; exit ${code}`]))))
    );
    const done = lines.at(-1)!;
    expect(done).toMatchObject({ msg: "command finished", command: "t", processes: 2, unexpected_failures: 1 });
    expect(done.process_ms as number).toBeGreaterThanOrEqual(90);
  });
});

describe("privacy", () => {
  const url = "https://user:TOKEN@example.com/acme/api.git";
  const secrets = ["TOKEN", "example.com", "/no/such/dir", "feature/secret-branch", "SECRET_STDERR"];
  const program = fromPromise(async () => {
    const script = "echo SECRET_STDERR >&2; exit 3";
    await inWork({ app: url, workspace: "/no/such/dir" }, () => runProcess("sh", ["-c", script, url]));
    await inWork({ app: "api" }, () =>
      realGitProcessRunner.run(["-C", "/no/such/dir", "fetch", url, "feature/secret-branch"], { nothrow: true })
    );
  });

  test("logs and spans hold no path, URL, branch or stderr, even one passed as a name", async () => {
    const { lines, spans } = await observe(program);
    expect(lines.filter((l) => l.program)).toHaveLength(2);
    const seen = JSON.stringify([lines, spans.map((s) => [s.name, [...s.attributes], s.status._tag === "Ended" && s.status.exit])], (_, v) =>
      typeof v === "bigint" ? String(v) : v
    );
    expect(seen).toContain("api");
    for (const secret of secrets) expect(seen).not.toContain(secret);
  });

  test("nor does OTLP, which exports app names and the failure's tag", async () => {
    const bodies: string[] = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        bodies.push(await req.text());
        return new Response("{}");
      },
    });
    try {
      await runJade(observeRun("t", program), { env: { JADE_OTLP_ENDPOINT: `http://127.0.0.1:${server.port}` } });
    } finally {
      server.stop(true);
    }
    const sent = bodies.join("\n");
    expect(sent).toContain('{"key":"jade.app","value":{"stringValue":"api"}}');
    expect(sent).toContain('"status":{"code":2,"message":"UnexpectedExit"}');
    expect(sent).toContain("jade_error_total");
    for (const secret of secrets) expect(sent).not.toContain(secret);
  });
});

test("with logging and OTLP off a command emits nothing and counts no process", async () => {
  const written: string[] = [];
  const write = process.stderr.write;
  process.stderr.write = ((chunk: string) => (written.push(String(chunk)), true)) as typeof process.stderr.write;
  try {
    await runCommand(
      fromPromise(async () => {
        const r = await inWork({ app: "api" }, () => runProcess("sh", ["-c", "exit 5"]));
        expect(r.exitCode).toBe(5);
      }).pipe(withWork({ workspace: "ws" })),
      { name: "quiet-test" }
    );
  } finally {
    process.stderr.write = write;
  }
  expect(written).toEqual([]);
  const mine = (await Effect.runPromise(Metric.snapshot)).filter((m) => m.attributes?.command === "quiet-test");
  expect(mine.map((m) => m.id)).toEqual(["jade_command_duration_ms"]);
});
