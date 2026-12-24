import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Metric from "effect/Metric";
import * as References from "effect/References";
import type * as LogLevel from "effect/LogLevel";
import { redactUrls } from "../core/redact.ts";
import { workAttributes } from "./run-context.ts";

/**
 * Logs, metrics and traces for jade's Effect runtime.
 *
 * jade is quiet by default: stdout is the command's output (often `--json` a
 * script parses) and stderr holds only its own messages. Nothing here writes
 * anything unless asked:
 *
 * - `JADE_LOG_LEVEL=trace|debug|info|warn|error` turns on structured logs: one
 *   JSON object per line on **stderr**, never stdout. Only the annotation keys
 *   in LOG_KEYS are written, every string has URLs redacted (a remote URL can
 *   carry a token) and is cut at 500 characters. Lines name the app and
 *   workspace they're about (run-context.ts), never a path, URL, branch or
 *   error message. Unset, `none` or `off`: no logs at all. At `debug` every
 *   program jade runs is a line; at `warn` only those that failed in a way the
 *   caller hadn't declared ordinary.
 * - `JADE_OTLP_ENDPOINT` (or the standard `OTEL_EXPORTER_OTLP_ENDPOINT`), a
 *   base URL such as http://localhost:4318, exports traces and metrics over
 *   OTLP/HTTP JSON. Logs are never exported. Exported spans carry only
 *   jade's own attributes, app and workspace names included, and a failed
 *   span only the error's `_tag` (messages hold git's stderr and argv).
 *   Metrics never carry app or workspace names.
 *   `OTEL_EXPORTER_OTLP_HEADERS` (`k=v,k2=v2`) adds headers. A dead collector
 *   costs at most a second at exit. runtime/otlp.ts decides what may leave
 *   the process.
 *
 * Spans and metrics are always recorded in-process under `runJade`, so tests
 * and the MCP server can read them without an exporter. A CLI command
 * (`runCommand`) with neither logging nor OTLP on records only its root span
 * and command metrics: per-call ones would be thrown away at exit, and making
 * them is most of the runtime's cold-start cost (`telemetryEnabled`).
 */

const LEVELS: Record<string, LogLevel.LogLevel> = {
  trace: "Trace",
  debug: "Debug",
  info: "Info",
  warn: "Warn",
  warning: "Warn",
  error: "Error",
  fatal: "Fatal",
  none: "None",
  off: "None",
};

/**
 * The minimum level from JADE_LOG_LEVEL; "None" when it's unset or not a level.
 * An unrecognised value says so once on stderr rather than guessing.
 */
export function logLevelFromEnv(env: Record<string, string | undefined> = process.env): LogLevel.LogLevel {
  const raw = env.JADE_LOG_LEVEL?.trim().toLowerCase();
  if (!raw) return "None";
  const level = LEVELS[raw];
  if (level) return level;
  process.stderr.write(
    `warn JADE_LOG_LEVEL=${redactUrls(raw)} isn't a level (trace, debug, info, warn, error, none); logging stays off\n`
  );
  return "None";
}

/**
 * The annotation keys a log line may carry. Anything else is dropped: log
 * annotations are added in many places and must never leak an environment
 * value, a file's contents or a credential by accident.
 */
const LOG_KEYS: ReadonlySet<string> = new Set([
  "command",
  "subcommand",
  "service",
  "method",
  "program",
  "app",
  "workspace",
  "hub",
  "stage",
  "outcome",
  "exit_code",
  "duration_ms",
  "error_tag",
  "count",
  "processes",
  "unexpected_failures",
  "process_ms",
]);

const MAX_VALUE = 500;

function clean(value: unknown): unknown {
  if (typeof value === "string") {
    const redacted = redactUrls(value);
    return redacted.length > MAX_VALUE ? `${redacted.slice(0, MAX_VALUE)}…` : redacted;
  }
  if (typeof value === "number" || typeof value === "boolean" || value === null) return value;
  if (value instanceof Error) return clean(value.message);
  return clean(String(value));
}

/** One log event as the JSON object jade writes: allowlisted, redacted */
export function formatLogLine(options: {
  message: unknown;
  logLevel: LogLevel.LogLevel;
  date: Date;
  annotations: Record<string, unknown>;
  span?: { name: string; traceId: string; spanId: string } | undefined;
}): Record<string, unknown> {
  const parts = Array.isArray(options.message) ? options.message : [options.message];
  const line: Record<string, unknown> = {
    ts: options.date.toISOString(),
    level: options.logLevel.toLowerCase(),
    msg: clean(parts.map((p) => (typeof p === "string" ? p : JSON.stringify(p))).join(" ")),
  };
  if (options.span) {
    line.span = options.span.name;
    line.trace_id = options.span.traceId;
    line.span_id = options.span.spanId;
  }
  for (const [key, value] of Object.entries(options.annotations)) {
    if (LOG_KEYS.has(key)) line[key] = clean(value);
  }
  return line;
}

/** Where log lines go; tests swap it to capture them */
export type LogSink = (line: string) => void;
const stderrSink: LogSink = (line) => {
  process.stderr.write(line + "\n");
};

/** jade's logger: JSON lines on stderr (or `sink`), allowlisted and redacted */
function makeJadeLogger(sink: LogSink = stderrSink) {
  return Logger.make((options) => {
    const span = options.fiber.cache.span;
    sink(
      JSON.stringify(
        formatLogLine({
          message: options.message,
          logLevel: options.logLevel,
          date: options.date,
          annotations: {
            ...workAttributes(options.fiber.context, ""),
            ...options.fiber.getRef(References.CurrentLogAnnotations),
          },
          span:
            span && span._tag === "Span" ? { name: span.name, traceId: span.traceId, spanId: span.spanId } : undefined,
        })
      )
    );
  });
}

/**
 * Replaces Effect's default console logger (which writes to stdout and would
 * break `--json`) with jade's, at the level JADE_LOG_LEVEL asks for. With
 * logging off there is no logger at all.
 */
export function loggingLayer(level: LogLevel.LogLevel = logLevelFromEnv(), sink?: LogSink) {
  return Layer.mergeAll(
    Logger.layer(level === "None" ? [] : [makeJadeLogger(sink)]),
    Layer.succeed(References.MinimumLogLevel, level)
  );
}

// ---------------------------------------------------------------------------
// Metrics

const DURATION_BOUNDARIES = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000];

/**
 * Each metric answers one question. Labels are fixed sets (command names,
 * programs, known subcommands, outcomes, error tags), never an app, a
 * workspace or anything a user typed.
 *
 * `command` is the command ("workspace new") or, in the MCP server, the tool
 * ("mcp jade_list"); "none" for an embedder's bare `runJade`.
 */
export const metrics = {
  /**
   * How slow is each command, how often does it run and how does it end?
   * `command`, `outcome` (ok, failed, interrupted, error)
   */
  commandDuration: Metric.histogram("jade_command_duration_ms", {
    description: "Wall time of a jade command",
    boundaries: DURATION_BOUNDARIES,
  }),
  /**
   * How many programs does each command start, and which?
   * `command`, `program`, `subcommand`, `outcome` (ok, expected_nonzero,
   * nonzero, spawn_failed, killed)
   */
  processes: Metric.counter("jade_process_total", { description: "External programs jade ran", incremental: true }),
  /** Which programs are slow? `program`, `subcommand` ("other" when it's not one jade knows) */
  processDuration: Metric.histogram("jade_process_duration_ms", {
    description: "Wall time of an external program",
    boundaries: DURATION_BOUNDARIES,
  }),
  /**
   * What goes wrong, and in which command? `command`, `tag`: the `_tag` of the
   * error that ended the command ("Defect" for an unexpected throw), or
   * UnexpectedExit / SpawnFailed for a program that failed on its own, whether
   * or not the command survived it.
   */
  errors: Metric.counter("jade_error_total", { description: "Failures in jade, by error tag", incremental: true }),
  /**
   * Which jade operations fail (even when the command copes), and which are
   * called more than they should be? `service`, `method`, `outcome` (ok,
   * error, interrupted)
   */
  backendCalls: Metric.counter("jade_backend_call_total", {
    description: "Calls into jade's git, filesystem, config and herdr backends",
    incremental: true,
  }),
};

// ---------------------------------------------------------------------------
// OTLP

/** The OTLP base URL from the environment, if any ("" when none) */
export function otlpEndpoint(env: Record<string, string | undefined> = process.env): string {
  return env.JADE_OTLP_ENDPOINT?.trim() || env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim() || "";
}

/**
 * Whether anything outside the process can see jade's spans, metrics or
 * logs: a log level (one `logLevelFromEnv` accepts, other than none/off) or
 * an OTLP endpoint. Says nothing about a bad level; `logLevelFromEnv` does.
 */
export function telemetryEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const raw = env.JADE_LOG_LEVEL?.trim().toLowerCase() ?? "";
  const level = Object.hasOwn(LEVELS, raw) ? LEVELS[raw] : undefined;
  return (level !== undefined && level !== "None") || otlpEndpoint(env) !== "";
}

/**
 * Logging plus OTLP export (runtime/otlp.ts), as the environment asks for.
 * The exporter is imported only when an endpoint is set: a run without one
 * doesn't pay to load it.
 */
export function observabilityLayer(env: Record<string, string | undefined> = process.env): Layer.Layer<never> {
  const endpoint = otlpEndpoint(env);
  const logging = loggingLayer(logLevelFromEnv(env));
  if (!endpoint) return logging;
  const otlp = Layer.unwrap(
    Effect.promise(() => import("./otlp.ts")).pipe(Effect.map(({ otlpExportLayer }) => otlpExportLayer(endpoint, env)))
  );
  return Layer.merge(logging, otlp);
}
