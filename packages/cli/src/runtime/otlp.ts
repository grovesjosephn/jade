import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as Tracer from "effect/Tracer";
import type * as Context from "effect/Context";
import { redactUrls } from "../core/redact.ts";
import { isCleanStop } from "./errors.ts";
import pkg from "../../package.json" with { type: "json" };

/**
 * A small OTLP/HTTP JSON exporter for jade's traces and metrics.
 *
 * jade doesn't use Effect's own Otlp modules: they bring an HTTP client,
 * Schema and Streams into the compiled binary, and parsing that costs every
 * invocation ~13ms whether or not anything is exported. This is one fetch per
 * signal, which is all a short-lived CLI (or the MCP server, every few
 * seconds) needs.
 *
 * What leaves the process is decided here and nowhere else:
 * - span names (jade's own: `jade status`, `git.worktreeAdd`, `process.git`);
 * - span attributes whose keys are jade's (`jade.*`, `process.*`,
 *   `mcp.tool`), string values redacted and cut short. They include the app
 *   and workspace names (`jade.app`, `jade.workspace`), since the endpoint is
 *   one the user picked, but no path, URL or branch; everything else Effect
 *   or a library adds (stack traces with local paths) is dropped;
 * - a failed span's error `_tag` only, never its message or stack (git's
 *   stderr and argv live there);
 * - span events by name only;
 * - jade's metrics (`jade_*`) with their attributes, which are all jade's own
 *   (command, program, subcommand, outcome, tag, service, method), with no
 *   app or workspace names.
 * Logs are never exported.
 */

const EXPORT_TIMEOUT_MS = 1000;
const INTERVAL = "5 seconds";
const MAX_QUEUE = 2048;
const MAX_VALUE = 200;

function exportableAttribute(key: string): boolean {
  return key.startsWith("jade.") || key.startsWith("process.") || key === "mcp.tool";
}

type AnyValue = { stringValue: string } | { intValue: number } | { doubleValue: number } | { boolValue: boolean };

function anyValue(value: unknown): AnyValue {
  if (typeof value === "boolean") return { boolValue: value };
  if (typeof value === "number") return Number.isInteger(value) ? { intValue: value } : { doubleValue: value };
  if (typeof value === "bigint") return { intValue: Number(value) };
  const text = redactUrls(String(value));
  return { stringValue: text.length > MAX_VALUE ? `${text.slice(0, MAX_VALUE)}…` : text };
}

function attributes(entries: Iterable<[string, unknown]>, keep: (key: string) => boolean = exportableAttribute) {
  const out: { key: string; value: AnyValue }[] = [];
  for (const [key, value] of entries) if (keep(key)) out.push({ key, value: anyValue(value) });
  return out;
}

/** A failure as it may be exported: its `_tag`, or "Defect" */
function failureTag(cause: Cause.Cause<unknown>): string {
  const failure = Cause.findErrorOption(cause);
  if (Option.isNone(failure)) return "Defect";
  const tag = (failure.value as { _tag?: unknown } | null)?._tag;
  return typeof tag === "string" ? tag : "Error";
}

const KIND: Record<Tracer.SpanKind, number> = { internal: 1, server: 2, client: 3, producer: 4, consumer: 5 };

function randomHex(bytes: number): string {
  const buf = crypto.getRandomValues(new Uint8Array(bytes));
  let s = "";
  for (const b of buf) s += b.toString(16).padStart(2, "0");
  return s;
}

interface ExportedSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: number;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: { key: string; value: AnyValue }[];
  events: { name: string; timeUnixNano: string; attributes: [] }[];
  status: { code: number; message?: string };
}

class ExportSpan implements Tracer.Span {
  readonly _tag = "Span";
  readonly name: string;
  readonly parent: Option.Option<Tracer.AnySpan>;
  readonly annotations: Context.Context<never>;
  readonly links: Array<Tracer.SpanLink>;
  readonly sampled: boolean;
  readonly kind: Tracer.SpanKind;
  readonly traceId: string;
  readonly spanId = randomHex(8);
  status: Tracer.SpanStatus;
  readonly attributes = new Map<string, unknown>();
  private readonly events: [string, bigint][] = [];

  constructor(
    options: Parameters<Tracer.Tracer["span"]>[0],
    private readonly onEnd: (span: ExportedSpan) => void
  ) {
    this.name = options.name;
    this.parent = options.parent;
    this.annotations = options.annotations;
    this.links = options.links;
    this.sampled = options.sampled;
    this.kind = options.kind;
    this.traceId = Option.isSome(options.parent) ? options.parent.value.traceId : randomHex(16);
    this.status = { _tag: "Started", startTime: options.startTime };
  }

  attribute(key: string, value: unknown): void {
    if (this.status._tag === "Started") this.attributes.set(key, value);
  }

  event(name: string, startTime: bigint): void {
    if (this.status._tag === "Started") this.events.push([name, startTime]);
  }

  addLinks(links: ReadonlyArray<Tracer.SpanLink>): void {
    this.links.push(...links);
  }

  end(endTime: bigint, exit: Exit.Exit<unknown, unknown>): void {
    if (this.status._tag === "Ended") return;
    const startTime = this.status.startTime;
    this.status = { _tag: "Ended", startTime, endTime, exit };
    if (!this.sampled) return;
    const attrs = attributes(this.attributes);
    let status: ExportedSpan["status"] = { code: 0 };
    if (Exit.isFailure(exit)) {
      const failure = Cause.findErrorOption(exit.cause);
      if (Cause.hasInterruptsOnly(exit.cause)) attrs.push({ key: "jade.interrupted", value: { boolValue: true } });
      else if (Option.isSome(failure) && isCleanStop(failure.value)) {
        attrs.push({ key: "jade.clean_stop", value: { boolValue: true } });
      } else status = { code: 2, message: failureTag(exit.cause) };
    }
    const parent = Option.getOrUndefined(this.parent);
    this.onEnd({
      traceId: this.traceId,
      spanId: this.spanId,
      ...(parent ? { parentSpanId: parent.spanId } : {}),
      name: this.name,
      kind: KIND[this.kind] ?? 1,
      startTimeUnixNano: String(startTime),
      endTimeUnixNano: String(endTime),
      attributes: attrs,
      events: this.events.map(([name, t]) => ({ name, timeUnixNano: String(t), attributes: [] })),
      status,
    });
  }
}

function parseHeaders(raw: string | undefined): Record<string, string> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (!raw) return headers;
  for (const pair of raw.split(",")) {
    const eq = pair.indexOf("=");
    if (eq <= 0) continue;
    try {
      headers[decodeURIComponent(pair.slice(0, eq).trim())] = decodeURIComponent(pair.slice(eq + 1).trim());
    } catch {
      // A malformed pair is skipped rather than failing the command.
    }
  }
  return headers;
}

/** Metric snapshots as OTLP metrics (cumulative); jade's only */
function exportMetrics(snapshots: ReadonlyArray<Metric.Metric.Snapshot>, start: string, now: string) {
  const byName = new Map<string, { name: string; description?: string; sum?: any; histogram?: any }>();
  for (const s of snapshots) {
    if (!s.id.startsWith("jade_")) continue;
    const attrs = attributes(Object.entries(s.attributes ?? {}), () => true);
    const base = { attributes: attrs, startTimeUnixNano: start, timeUnixNano: now };
    let metric = byName.get(s.id);
    if (s.type === "Counter") {
      metric ??= { name: s.id, description: s.description, sum: { aggregationTemporality: 2, isMonotonic: true, dataPoints: [] } };
      metric.sum.dataPoints.push({ ...base, asDouble: Number(s.state.count) });
    } else if (s.type === "Histogram") {
      metric ??= { name: s.id, description: s.description, histogram: { aggregationTemporality: 2, dataPoints: [] } };
      const bounds: number[] = [];
      const counts: number[] = [];
      let prev = 0;
      for (const [boundary, cumulative] of s.state.buckets) {
        if (boundary === Number.POSITIVE_INFINITY) break;
        bounds.push(boundary);
        counts.push(cumulative - prev);
        prev = cumulative;
      }
      counts.push(s.state.count - prev);
      metric.histogram.dataPoints.push({
        ...base,
        count: s.state.count,
        sum: s.state.sum,
        ...(s.state.count > 0 ? { min: s.state.min, max: s.state.max } : {}),
        bucketCounts: counts,
        explicitBounds: bounds,
      });
    } else {
      continue;
    }
    byName.set(s.id, metric);
  }
  return [...byName.values()];
}

/**
 * Traces and metrics to `baseUrl` (`/v1/traces`, `/v1/metrics`): spans as
 * they end, every few seconds and when the run's scope closes; metrics at
 * those times too. An unreachable collector costs at most EXPORT_TIMEOUT_MS
 * per flush and is otherwise ignored: telemetry never fails a command.
 */
export function otlpExportLayer(baseUrl: string, env: Record<string, string | undefined>): Layer.Layer<never> {
  const base = baseUrl.replace(/\/+$/, "");
  const headers = parseHeaders(env.OTEL_EXPORTER_OTLP_HEADERS);
  const resource = {
    attributes: attributes(
      [
        ["service.name", env.OTEL_SERVICE_NAME || "jade"],
        ["service.version", pkg.version],
      ],
      () => true
    ),
  };
  const scope = { name: "jade", version: pkg.version };
  const startNanos = String(BigInt(Date.now()) * 1_000_000n);

  const post = (path: string, body: unknown) =>
    Effect.promise(() =>
      fetch(`${base}${path}`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(EXPORT_TIMEOUT_MS),
      }).then(
        (r) => r.body?.cancel(),
        () => {}
      )
    );

  return Layer.effect(
    Tracer.Tracer,
    Effect.gen(function* () {
      let queue: ExportedSpan[] = [];
      const tracer = Tracer.make({
        span: (options) =>
          new ExportSpan(options, (span) => {
            if (queue.length < MAX_QUEUE) queue.push(span);
          }),
      });

      const flushSpans = Effect.suspend(() => {
        if (queue.length === 0) return Effect.void;
        const spans = queue;
        queue = [];
        return post("/v1/traces", { resourceSpans: [{ resource, scopeSpans: [{ scope, spans }] }] });
      });
      const flushMetrics = Effect.flatMap(Metric.snapshot, (snapshots) => {
        const metrics = exportMetrics(snapshots, startNanos, String(BigInt(Date.now()) * 1_000_000n));
        if (metrics.length === 0) return Effect.void;
        return post("/v1/metrics", { resourceMetrics: [{ resource, scopeMetrics: [{ scope, metrics }] }] });
      });
      const flush = Effect.all([flushSpans, flushMetrics], { concurrency: 2, discard: true });

      yield* Effect.forkScoped(Effect.forever(Effect.andThen(Effect.sleep(INTERVAL), flush)));
      yield* Effect.addFinalizer(() => flush);
      return tracer;
    })
  );
}
