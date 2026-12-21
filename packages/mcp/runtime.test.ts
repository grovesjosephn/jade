import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import type * as Tracer from "effect/Tracer";
import { GitError } from "../cli/src/adapters/git-process.ts";
import { runProcess } from "../cli/src/adapters/process.ts";
import { BackendError, HubNotFound, ProcessFailed } from "../cli/src/runtime/index.ts";
import { toToolError } from "./errors.ts";
import { makeRuntime, runTool } from "./runtime.ts";
import { Jade, jadeOperations, type JadeOperations } from "./service.ts";

const request = (signal = new AbortController().signal) => ({ signal, requestId: 7 });
const fake = (operations: Partial<JadeOperations>) =>
  makeRuntime(Jade.layer("/nowhere", { ...jadeOperations, ...operations }));
const text = (result: Awaited<ReturnType<typeof runTool>>) => (result.content as { text: string }[])[0]!.text;
const newWorkspace = (name: string) => Jade.use((jade) => jade.newWorkspace(name, ["api"]));
const created = (name: string) => ({ name, path: name, apps: ["api"], present: [], failed: [] });

test("each call gets its own scope and span", async () => {
  const runtime = fake({});
  const spans: Tracer.Span[] = [];
  let released = 0;
  const operation = Effect.gen(function*() {
    spans.push(yield* Effect.currentSpan.pipe(Effect.orDie));
    yield* Effect.addFinalizer(() => Effect.sync(() => void released++));
    return {};
  });
  await runTool(runtime, "jade_list", operation, request());
  expect(released).toBe(1);
  await runTool(runtime, "jade_list", operation, request());
  expect(released).toBe(2);
  expect(spans[0]!.name).toBe("jade.mcp/jade_list");
  expect(spans[0]!.attributes.get("mcp.tool")).toBe("jade_list");
  expect(spans[0]!.attributes.has("mcp.request_id")).toBe(false);
  expect(spans[0]!.status._tag).toBe("Ended");
  expect(spans[0]!.spanId).not.toBe(spans[1]!.spanId);
  await runtime.dispose();
});

test("cancellation and disposal interrupt a call and run its finalizers", async () => {
  for (const reason of ["cancel", "dispose"]) {
    const runtime = fake({});
    const controller = new AbortController();
    const started = Promise.withResolvers<void>();
    let released = false;
    const result = runTool(runtime, "jade_list", Effect.gen(function*() {
      yield* Effect.addFinalizer(() => Effect.sync(() => void (released = true)));
      started.resolve();
      return yield* Effect.never;
    }), request(controller.signal));
    await started.promise;
    if (reason === "cancel") controller.abort();
    else await runtime.dispose();
    expect(text(await result)).toBe(reason === "cancel" ? "Request cancelled" : "Jade MCP server is shutting down");
    expect(released).toBe(true);
    await runtime.dispose();
  }
});

test("writes are serialized, a queued one can be cancelled and a running one finishes", async () => {
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const events: string[] = [];
  const runtime = fake({
    async newWorkspace(_, name) {
      events.push(`start ${name}`);
      started.resolve();
      await gate.promise;
      events.push(`end ${name}`);
      return created(name);
    },
  });
  const running = new AbortController();
  const queued = new AbortController();
  const first = runTool(runtime, "jade_new", newWorkspace("first"), request(running.signal));
  await started.promise;
  const second = runTool(runtime, "jade_new", newWorkspace("second"), request(queued.signal));
  const third = runTool(runtime, "jade_new", newWorkspace("third"), request());
  queued.abort();
  running.abort();
  expect(text(await second)).toBe("Request cancelled");
  expect(events).toEqual(["start first"]);
  gate.resolve();
  expect((await first).isError).toBe(true);
  expect((await third).isError).toBeUndefined();
  expect(events).toEqual(["start first", "end first", "start third", "end third"]);
  await runtime.dispose();
});

test("a request cancelled before it runs never starts", async () => {
  let calls = 0;
  const runtime = fake({ async newWorkspace(_, name) { calls++; return created(name); } });
  const result = await runTool(runtime, "jade_new", newWorkspace("x"), request(AbortSignal.abort()));
  expect(text(result)).toBe("Request cancelled");
  expect(calls).toBe(0);
  await runtime.dispose();
});

test("failures are typed and redacted, and defects stay tool errors", async () => {
  const secret = "failed for https://me:token@example.org/repo";
  const git = toToolError(new GitError(["fetch"], undefined, 128, secret));
  expect(git).toMatchObject({ _tag: "GitFailure", exitCode: 128 });
  expect(git.message).not.toContain("token");
  expect(toToolError(new Error(secret))).toMatchObject({ _tag: "OperationFailed" });
  const exited = new ProcessFailed({ program: "git", args: ["fetch"], exitCode: 1, stderr: secret });
  const wrapped = toToolError(new BackendError({ service: "git", method: "fetch", cause: exited }));
  expect(wrapped).toMatchObject({ _tag: "GitFailure", exitCode: 1 });
  expect(wrapped.message).not.toContain("token");
  expect(toToolError(new HubNotFound({ message: "no hub" }))).toMatchObject({ _tag: "RequestError" });

  const runtime = fake({ async list() { throw new Error(secret); } });
  for (const operation of [Jade.use((jade) => jade.list()), Effect.die(new Error(secret))]) {
    const result = await runTool(runtime, "jade_list", operation, request());
    expect(result).toEqual({
      isError: true,
      content: [{ type: "text", text: "failed for https://***@example.org/repo" }],
    });
  }
  await runtime.dispose();
});

test("cancelling a read kills the program it started", async () => {
  const dir = await mkdtemp(join(tmpdir(), "jade-mcp-"));
  const pidFile = join(dir, "pid");
  const runtime = fake({
    async list() {
      await runProcess("sh", ["-c", `echo $$ > '${pidFile}.tmp'; mv '${pidFile}.tmp' '${pidFile}'; exec sleep 30`]);
      throw new Error("not cancelled");
    },
  });
  try {
    const controller = new AbortController();
    const result = runTool(runtime, "jade_list", Jade.use((jade) => jade.list()), request(controller.signal));
    while (!(await Bun.file(pidFile).exists())) await Bun.sleep(10);
    const pid = Number(await Bun.file(pidFile).text());
    controller.abort();
    expect(text(await result)).toBe("Request cancelled");
    const alive = () => {
      try { return process.kill(pid, 0); } catch { return false; }
    };
    while (alive()) await Bun.sleep(10);
  } finally {
    await runtime.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("operations get instrumented services that stop with the call", async () => {
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const after = Promise.withResolvers<unknown>();
  const runtime = fake({
    async list({ cwd, fs }, apps) {
      expect(cwd).toBe("/nowhere");
      expect(apps).toEqual(["api"]);
      expect(await fs.pathExists("/")).toBe(true);
      started.resolve();
      await resume.promise;
      after.resolve(await fs.pathExists("/").catch((error) => error.name));
      throw new Error("not cancelled");
    },
  });
  const controller = new AbortController();
  const result = runTool(runtime, "jade_list", Jade.use((jade) => jade.list(["api"])), request(controller.signal));
  await started.promise;
  controller.abort();
  expect(text(await result)).toBe("Request cancelled");
  resume.resolve();
  expect(await after.promise).toBe("AbortError");
  await runtime.dispose();
});

test("adoption and jade_new share one writer; a queued adoption can be cancelled, a running one finishes", async () => {
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const events: string[] = [];
  const runtime = fake({
    async adopt(_, name) {
      events.push(`start ${name}`);
      started.resolve();
      await gate.promise;
      events.push(`end ${name}`);
      throw new Error("could not write https://me:token@example.org/x");
    },
    async newWorkspace(_, name) {
      events.push(`new ${name}`);
      return created(name);
    },
  });
  const adopt = (name: string) => Jade.use((jade) => jade.adopt(name));
  const running = new AbortController();
  const queued = new AbortController();
  const first = runTool(runtime, "jade_doctor_adopt", adopt("first"), request(running.signal));
  await started.promise;
  const second = runTool(runtime, "jade_doctor_adopt", adopt("second"), request(queued.signal));
  const third = runTool(runtime, "jade_new", newWorkspace("third"), request());
  queued.abort();
  running.abort();
  expect(text(await second)).toBe("Request cancelled");
  expect(events).toEqual(["start first"]);
  gate.resolve();
  const failed = await first;
  expect(failed.isError).toBe(true);
  expect(text(failed)).not.toContain("token");
  await third;
  expect(events).toEqual(["start first", "end first", "new third"]);
  await runtime.dispose();
});
