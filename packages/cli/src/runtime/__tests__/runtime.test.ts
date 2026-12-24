import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as Effect from "effect/Effect";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as Tracer from "effect/Tracer";
import { runProcess } from "../../adapters/process.ts";
import { createMockGitBackend } from "../../test/mock-git-backend.ts";
import { CommandFailed, ProcessFailed } from "../errors.ts";
import { runProcessEffect } from "../../adapters/process.ts";
import { formatLogLine, logLevelFromEnv, loggingLayer, otlpEndpoint, telemetryEnabled } from "../observability.ts";
import { fromPromise, runCommand, runJade } from "../runtime.ts";
import { core, Git } from "../services.ts";

/** A tracer that keeps every span it makes */
function recordingTracer() {
  const spans: Tracer.NativeSpan[] = [];
  const tracer = Tracer.make({
    span(options) {
      const span = new Tracer.NativeSpan(options);
      spans.push(span);
      return span;
    },
  });
  const parentName = (s: Tracer.NativeSpan) => {
    const p = Option.getOrUndefined(s.parent);
    return p && p._tag === "Span" ? p.name : undefined;
  };
  return { spans, tracer, parentName };
}

describe("logging", () => {
  test("JADE_LOG_LEVEL: off unless set, case-insensitive, unknown values stay off", () => {
    expect(logLevelFromEnv({})).toBe("None");
    expect(logLevelFromEnv({ JADE_LOG_LEVEL: "" })).toBe("None");
    expect(logLevelFromEnv({ JADE_LOG_LEVEL: "DEBUG" })).toBe("Debug");
    expect(logLevelFromEnv({ JADE_LOG_LEVEL: "warn" })).toBe("Warn");
    expect(logLevelFromEnv({ JADE_LOG_LEVEL: "off" })).toBe("None");
    expect(logLevelFromEnv({ JADE_LOG_LEVEL: "loud" })).toBe("None");
  });

  test("a log line keeps only allowlisted keys and redacts URLs", () => {
    const line = formatLogLine({
      message: "cloning https://user:secret@github.com/acme/api.git",
      logLevel: "Info",
      date: new Date(0),
      annotations: { command: "add", app: "https://tok@host/x", GITHUB_TOKEN: "ghp_x", env: { A: "1" }, error: "stderr" },
    });
    expect(line).toEqual({
      ts: "1970-01-01T00:00:00.000Z",
      level: "info",
      msg: expect.not.stringContaining("secret"),
      command: "add",
      app: expect.not.stringContaining("tok@"),
    });
  });

  test("nothing is logged by default; with a level, JSON lines go to the sink", async () => {
    const program = Effect.gen(function* () {
      yield* Effect.logDebug("debug line");
      yield* Effect.logInfo("info line").pipe(Effect.annotateLogs({ app: "api", secret: "x" }));
    });

    const quiet: string[] = [];
    await Effect.runPromise(program.pipe(Effect.provide(loggingLayer("None", (l) => quiet.push(l)))));
    expect(quiet).toEqual([]);

    const lines: string[] = [];
    await Effect.runPromise(program.pipe(Effect.provide(loggingLayer("Info", (l) => lines.push(l)))));
    expect(lines.map((l) => JSON.parse(l))).toEqual([
      expect.objectContaining({ level: "info", msg: "info line", app: "api" }),
    ]);
    expect(lines[0]).not.toContain("secret");
  });

  test("no stdout from the runtime, even with logging on", async () => {
    const writes: string[] = [];
    const orig = process.stdout.write.bind(process.stdout);
    const origLog = console.log;
    process.stdout.write = ((c: unknown) => (writes.push(String(c)), true)) as typeof process.stdout.write;
    console.log = (...a: unknown[]) => void writes.push(a.join(" "));
    const origErr = process.stderr.write.bind(process.stderr);
    process.stderr.write = (() => true) as typeof process.stderr.write;
    try {
      await runJade(Effect.logError("to stderr only"), { env: { JADE_LOG_LEVEL: "debug" } });
    } finally {
      process.stdout.write = orig;
      console.log = origLog;
      process.stderr.write = origErr;
    }
    expect(writes).toEqual([]);
  });
});

describe("tracing", () => {
  test("a Promise backend called from core code nests its span and its process under the caller", async () => {
    const { spans, tracer, parentName } = recordingTracer();
    const mock = createMockGitBackend();
    // A backend method that spawns a real (harmless) process, as the real ones do.
    mock.git.currentBranch = async () => (await runProcess("true", [])).stdout;

    await runJade(
      // Core code holds the Promise backend, not the service.
      core("coreFunction", (b) => b.git.currentBranch("/x")).pipe(Effect.withSpan("jade test"), Effect.withTracer(tracer)),
      { backends: { git: mock.git } }
    );

    const byName = (n: string) => spans.find((s) => s.name === n)!;
    expect(parentName(byName("core.coreFunction"))).toBe("jade test");
    expect(parentName(byName("git.currentBranch"))).toBe("core.coreFunction");
    expect(parentName(byName("process.true"))).toBe("git.currentBranch");
    expect(new Set(spans.map((s) => s.traceId)).size).toBe(1);
  });

  test("outside a run, backends and runProcess behave as plain Promises", async () => {
    const r = await runProcess("sh", ["-c", "echo hi; exit 3"]);
    expect(r).toEqual({ stdout: "hi\n", stderr: "", exitCode: 3 });
    expect((await runProcess("/no/such/program", [])).exitCode).toBe(127);
  });
});

describe("metrics", () => {
  test("process runs and backend calls are counted", async () => {
    const mock = createMockGitBackend();
    const counts = await runJade(
      Effect.gen(function* () {
        const git = yield* Git;
        yield* git.listBranches("/nowhere").pipe(Effect.ignore);
        yield* fromPromise(() => runProcess("true", []));
        const snapshot = yield* Metric.snapshot;
        const total = (id: string, attr: Record<string, string>) =>
          snapshot
            .filter((s) => s.id === id && Object.entries(attr).every(([k, v]) => s.attributes?.[k] === v))
            .reduce((n, s) => n + ((s.state as { count?: number }).count ?? 0), 0);
        return {
          process: total("jade_process_total", { program: "other", outcome: "ok" }),
          backend: total("jade_backend_call_total", { service: "git", method: "listBranches" }),
        };
      }),
      { backends: { git: mock.git } }
    );
    expect(counts.process).toBeGreaterThanOrEqual(1);
    expect(counts.backend).toBeGreaterThanOrEqual(1);
  });
});

describe("per-call instrumentation in CLI commands", () => {
  test("telemetryEnabled: a real log level or an OTLP endpoint", () => {
    expect(telemetryEnabled({})).toBe(false);
    expect(telemetryEnabled({ JADE_LOG_LEVEL: "off" })).toBe(false);
    expect(telemetryEnabled({ JADE_LOG_LEVEL: "none" })).toBe(false);
    expect(telemetryEnabled({ JADE_LOG_LEVEL: "loud" })).toBe(false);
    expect(telemetryEnabled({ JADE_LOG_LEVEL: "constructor" })).toBe(false);
    expect(telemetryEnabled({ JADE_LOG_LEVEL: " Debug " })).toBe(true);
    expect(telemetryEnabled({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://o:4318" })).toBe(true);
    expect(telemetryEnabled({ JADE_OTLP_ENDPOINT: "http://j:4318" })).toBe(true);
  });

  /** Backend calls and processes counted while `runCommand` runs a git call and a process */
  async function countedUnderRunCommand(env: Record<string, string>) {
    const mock = createMockGitBackend();
    mock.git.currentBranch = async () => (await runProcess("true", [])).stdout;
    const lines: string[] = [];
    const write = process.stderr.write;
    Object.assign(process.env, env);
    process.stderr.write = ((chunk: string) => (lines.push(String(chunk)), true)) as typeof process.stderr.write;
    const counts = { backend: -1, process: -1 };
    try {
      await runCommand(
        Effect.gen(function* () {
          const total = (snapshot: ReadonlyArray<Metric.Metric.Snapshot>, id: string, attr: Record<string, string>) =>
            snapshot
              .filter((m) => m.id === id && Object.entries(attr).every(([k, v]) => m.attributes?.[k] === v))
              .reduce((n, m) => n + ((m.state as { count?: number }).count ?? 0), 0);
          const count = (snapshot: ReadonlyArray<Metric.Metric.Snapshot>) => ({
            backend: total(snapshot, "jade_backend_call_total", { service: "git", method: "currentBranch" }),
            process: total(snapshot, "jade_process_total", { program: "other" }),
          });
          const before = count(yield* Metric.snapshot);
          const git = yield* Git;
          // Promise code holding the backend, as core does, and an Effect call.
          yield* core("inCore", (b) => b.git.currentBranch("/x"));
          yield* git.currentBranch("/x");
          const after = count(yield* Metric.snapshot);
          counts.backend = after.backend - before.backend;
          counts.process = after.process - before.process;
        }),
        { name: "count-test", backends: { git: mock.git } }
      );
    } finally {
      process.stderr.write = write;
      for (const key of Object.keys(env)) delete process.env[key];
    }
    return { ...counts, lines };
  }

  test("off by default: no per-call spans or metrics, nothing on stderr", async () => {
    const { backend, process: processes, lines } = await countedUnderRunCommand({});
    expect(backend).toBe(0);
    expect(processes).toBe(0);
    expect(lines).toEqual([]);
  });

  test("JADE_LOG_LEVEL turns them back on, with the process log line", async () => {
    const { backend, process: processes, lines } = await countedUnderRunCommand({ JADE_LOG_LEVEL: "debug" });
    expect(backend).toBe(2);
    expect(processes).toBe(2);
    const ran = lines.map((l) => JSON.parse(l)).filter((l) => l.program === "true");
    expect(ran).toHaveLength(2);
    expect(ran[0]).toMatchObject({ level: "debug", span: "process.true", outcome: "ok", command: "count-test" });
  });

  test("runJade always records them, telemetry or not", async () => {
    const mock = createMockGitBackend();
    mock.git.currentBranch = async () => (await runProcess("true", [])).stdout;
    const { spans, tracer, parentName } = recordingTracer();
    await runJade(
      core("inCore", (b) => b.git.currentBranch("/x")).pipe(Effect.withSpan("embedded"), Effect.withTracer(tracer)),
      { backends: { git: mock.git } }
    );
    expect(parentName(spans.find((s) => s.name === "process.true")!)).toBe("git.currentBranch");
  });
});

/** Wait until `sleep <marker>` is running, or is gone; the test's own timeout ends a wait that never comes true */
async function sleeper(marker: string, state: "running" | "gone") {
  const wanted = state === "running" ? 0 : 1; // pgrep: found, no such process
  while ((await runProcess("pgrep", ["-f", `sleep ${marker}`])).exitCode !== wanted) await Bun.sleep(10);
}

describe("cancellation", () => {
  test("aborting a run kills the child process it's waiting on", async () => {
    const marker = `${10 + Math.random()}`; // unique argv to find the process by
    const controller = new AbortController();
    const run = runJade(fromPromise(() => runProcess("sleep", [marker])), { signal: controller.signal });
    await sleeper(marker, "running");

    const aborted = Date.now();
    controller.abort();
    await expect(run).rejects.toMatchObject({ name: "AbortError" });
    expect(Date.now() - aborted).toBeLessThan(3000);
    await sleeper(marker, "gone");
  });

  test("an explicit signal works outside a run too", async () => {
    const controller = new AbortController();
    const p = runProcess("sleep", ["5"], { signal: controller.signal });
    setTimeout(() => controller.abort(), 50);
    const r = await p;
    expect(r.exitCode).not.toBe(0);
  });
});

describe("runCommand", () => {
  async function exitCodeOf(fn: () => Promise<void>): Promise<number | undefined> {
    const orig = process.exit;
    let code: number | undefined;
    process.exit = ((c?: number) => {
      code = c ?? 0;
      throw new Error(`EXIT:${code}`);
    }) as typeof process.exit;
    try {
      await fn();
    } catch {
      // the stub throws
    } finally {
      process.exit = orig;
    }
    return code;
  }

  test("success exits nothing; a refusal exits its code after the program is done", async () => {
    let finalized = false;
    expect(await exitCodeOf(() => runCommand(Effect.void, { name: "t" }))).toBeUndefined();
    const code = await exitCodeOf(() =>
      runCommand(
        Effect.fail(new CommandFailed({ message: "no", exitCode: 2 })).pipe(
          Effect.ensuring(Effect.sync(() => (finalized = true)))
        ),
        { name: "t" }
      )
    );
    expect(code).toBe(2);
    expect(finalized).toBe(true);
  });

  test("a clean stop (CommandFailed with exit 0) counts as ok, not failed", async () => {
    const lines: string[] = [];
    const write = process.stderr.write;
    process.env.JADE_LOG_LEVEL = "info";
    process.stderr.write = ((chunk: string) => (lines.push(String(chunk)), true)) as typeof process.stderr.write;
    let code: number | undefined;
    try {
      code = await exitCodeOf(() =>
        runCommand(Effect.fail(new CommandFailed({ message: "", silent: true, exitCode: 0 })), { name: "stop-test" })
      );
    } finally {
      process.stderr.write = write;
      delete process.env.JADE_LOG_LEVEL;
    }
    expect(code).toBe(0);
    const finished = lines.map((l) => JSON.parse(l)).find((l) => l.msg === "command finished");
    expect(finished).toMatchObject({ command: "stop-test", outcome: "ok" });
    expect(finished.error_tag).toBeUndefined();
  });

  /** `promise`, or a failure saying what never happened */
  async function within<A>(ms: number, what: string, promise: Promise<A>): Promise<A> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms waiting for ${what}`)), ms);
    });
    try {
      return await Promise.race([promise, late]);
    } finally {
      clearTimeout(timer);
    }
  }

  test("a real SIGINT/SIGTERM ends jade by that signal after cleanup, so shell loops stop", async () => {
    const dir = await mkdtemp(join(tmpdir(), "jade-signal-"));
    const script = join(dir, "run.ts");
    // The script is outside the repo, so a bare "effect/Effect" would come from
    // Bun's global cache: import the file runtime.ts itself resolves.
    const effect = Bun.resolveSync("effect/Effect", resolve(import.meta.dir, ".."));
    await Bun.write(
      script,
      `import * as Effect from ${JSON.stringify(effect)};
import { runCommand } from ${JSON.stringify(resolve(import.meta.dir, "../runtime.ts"))};
await runCommand(
  Effect.sync(() => console.log("ready")).pipe(
    Effect.andThen(Effect.never),
    Effect.ensuring(Effect.sync(() => console.log("cleaned"))),
    Effect.onInterrupt(() => Effect.sync(() => console.log("interrupted")))
  ),
  { name: "t" }
);
`
    );
    try {
      for (const signal of ["SIGINT", "SIGTERM"] as const) {
        const proc = Bun.spawn([process.execPath, "--no-install", script], {
          cwd: resolve(import.meta.dir, "../../.."),
          stdout: "pipe",
          stderr: "pipe",
        });
        try {
          const stderr = new Response(proc.stderr).text();
          const reader = proc.stdout.getReader();
          const decoder = new TextDecoder();
          let stdout = "";
          const readUntil = async (done: () => boolean) => {
            while (!done()) {
              const chunk = await reader.read();
              if (chunk.done) return;
              stdout += decoder.decode(chunk.value, { stream: true });
            }
          };
          await within(10_000, "the child to say it's ready", readUntil(() => stdout.includes("ready\n")));
          // Closed stdout without "ready": the child failed to start.
          if (!stdout.includes("ready\n")) throw new Error(`child never became ready: ${await stderr}`);
          proc.kill(signal);
          await within(10_000, `the child to die of ${signal}`, proc.exited);
          await within(10_000, "the child's stdout to close", readUntil(() => false));
          expect(proc.signalCode).toBe(signal);
          expect(stdout).toContain("cleaned");
          expect(stdout).toContain("interrupted");
        } finally {
          proc.kill("SIGKILL");
        }
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("a defect is rethrown unchanged", async () => {
    const boom = new Error("boom");
    await expect(runCommand(Effect.die(boom), { name: "t" })).rejects.toBe(boom);
  });

  test("SIGTERM interrupts the program, kills its child and exits 143", async () => {
    // With telemetry off, so this is the uninstrumented path: the child gets
    // the run's AbortSignal without a span or fiber of its own.
    expect(telemetryEnabled()).toBe(false);
    const marker = `${20 + Math.random()}`;
    const code = await exitCodeOf(async () => {
      const run = runCommand(fromPromise(async () => void (await runProcess("sleep", [marker]))), { name: "t" });
      // Signal only once the child is really there, or there's nothing to kill.
      await sleeper(marker, "running");
      process.emit("SIGTERM");
      await run;
    });
    expect(code).toBe(143);
    await sleeper(marker, "gone");
  });
});

describe("OTLP", () => {
  test("endpoint from JADE_OTLP_ENDPOINT, else OTEL_EXPORTER_OTLP_ENDPOINT, else none", () => {
    expect(otlpEndpoint({})).toBe("");
    expect(otlpEndpoint({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://o:4318" })).toBe("http://o:4318");
    expect(otlpEndpoint({ JADE_OTLP_ENDPOINT: "http://j:4318", OTEL_EXPORTER_OTLP_ENDPOINT: "http://o" })).toBe(
      "http://j:4318"
    );
  });

  test("a dead collector doesn't hold up the run", async () => {
    const started = Date.now();
    const value = await runJade(Effect.succeed(1).pipe(Effect.withSpan("x")), {
      env: { JADE_OTLP_ENDPOINT: "http://127.0.0.1:9" },
    });
    expect(value).toBe(1);
    expect(Date.now() - started).toBeLessThan(3000);
  });

  test("spans reach a collector", async () => {
    const bodies: unknown[] = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        bodies.push({ path: new URL(req.url).pathname, body: await req.json() });
        return new Response("{}", { headers: { "content-type": "application/json" } });
      },
    });
    try {
      await runJade(
        Effect.all([
          Effect.succeed(1).pipe(Effect.withSpan("jade otlp-test")),
          Effect.exit(
            Effect.fail(new CommandFailed({ message: "", silent: true, exitCode: 0 })).pipe(
              Effect.withSpan("jade clean-stop")
            )
          ),
        ]),
        { env: { JADE_OTLP_ENDPOINT: `http://127.0.0.1:${server.port}` } }
      );
    } finally {
      server.stop(true);
    }
    const traces = bodies.filter((b) => (b as { path: string }).path === "/v1/traces");
    expect(JSON.stringify(traces)).toContain("jade otlp-test");
    // A clean stop (exit 0) isn't exported as an error
    const spans = traces.flatMap((t: any) =>
      t.body.resourceSpans.flatMap((r: any) => r.scopeSpans.flatMap((s: any) => s.spans))
    );
    const stop = spans.find((s: any) => s.name === "jade clean-stop");
    expect(stop.status.code).toBe(0);
    expect(stop.attributes).toContainEqual({ key: "jade.clean_stop", value: { boolValue: true } });
  });

  test("nothing secret reaches the collector: no messages, stderr, argv, URLs or foreign attributes", async () => {
    const bodies: string[] = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        bodies.push(`${new URL(req.url).pathname} ${await req.text()}`);
        return new Response("{}", { headers: { "content-type": "application/json" } });
      },
    });
    const mock = createMockGitBackend();
    mock.git.fetch = async () => {
      throw new Error("fatal: could not read from https://user:TOKEN_IN_URL@example.com/acme/api.git SECRET_IN_MESSAGE");
    };
    const program = Effect.gen(function* () {
      yield* Effect.annotateCurrentSpan({ "env.GITHUB_TOKEN": "SECRET_ATTR", "jade.app": "https://u:TOKEN_ATTR@h/x" });
      yield* Effect.logError("log SECRET_LOG https://u:TOKEN_LOG@h/x");
      const r = yield* runProcessEffect("sh", ["-c", "echo SECRET_STDERR >&2; exit 3", "SECRET_ARGV"]);
      yield* Effect.ignore(Effect.fail(new ProcessFailed({ service: "core", method: "x", program: "sh", exitCode: r.exitCode, cause: new Error(`SECRET_ARGV ${r.stderr}`) })).pipe(Effect.withSpan("jade fails")));
      const git = yield* Git;
      yield* git.fetch("/bare");
    }).pipe(Effect.withSpan("jade secrets"));
    try {
      await runJade(program, {
        backends: { git: mock.git },
        env: { JADE_OTLP_ENDPOINT: `http://127.0.0.1:${server.port}/`, JADE_LOG_LEVEL: "debug" },
      }).catch(() => {});
    } finally {
      server.stop(true);
    }
    const all = bodies.join("\n");
    expect(all).toContain("jade secrets");
    expect(all).toContain("git.fetch");
    expect(all).toContain("BackendError");
    expect(all).toContain("ProcessFailed");
    expect(all).toContain("jade_process_total");
    expect(bodies.some((b) => b.startsWith("/v1/logs"))).toBe(false);
    for (const secret of ["SECRET", "TOKEN", "user:", "env.GITHUB"]) expect(all).not.toContain(secret);
  });
});
