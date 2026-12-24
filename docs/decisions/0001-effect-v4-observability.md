# Adopt Effect v4 at the observability boundary

## Context

Jade's CLI output serves interactive users, shell wrappers, agents and Herdr. Some commands reserve stdout for one JSON document, a directory path, or shell source. Users and scripts also depend on exit codes, deprecation notices and structured diagnostic codes. An MCP stdio server reserves stdout for its protocol messages.

Merely adopting a runtime could affect each entry point's startup cost, compiled size and output. The current command, prompt, and backend APIs give us boundaries where we can introduce observability incrementally.

## Decision

Start with internal logging and observability at application boundaries. Keep the Effect runtime scoped to the code that owns each entry point and use it to attach context to operations as they migrate. Preserve the current command syntax, Clack presentation, shell handoff, diagnostics and JSON shapes. Keep telemetry opt-in and place enabled diagnostic output on stderr, separate from command results and MCP frames. Pass selected metadata through the logger and apply redaction before any user-provided data reaches a sink. Avoid recording environment contents, credentials, Git command output, or MCP request bodies as attributes. App and workspace names may appear in local logs and in spans; paths, URLs, branch names and error messages may not, and metric labels never name an app or workspace. [`docs/observability.md`](../observability.md) lists what is recorded.

1. Establish subprocess contracts for machine output, Herdr compatibility, aliases, exit codes and the shell handoff. Record a pre-Effect startup and binary-size baseline.
2. Wire Effect v4 into the CLI and MCP observability boundaries. Verify successful and failing machine-readable calls with logs disabled and enabled. Keep presentation and domain diagnostics in their existing interfaces. Verify the compiled Bun artifact as well as the source entry point.
3. Convert individual workflows where scoped resources, concurrency, cancellation, or typed errors help solve a concrete problem. At each boundary, translate typed failures into the existing public diagnostics and preserve interruption and cleanup behavior. Consider additional telemetry exporters separately once a destination and data policy are defined.

This stages adoption without requiring a parser replacement or a rewrite of the core Git and filesystem backends. The initial runtime can be removed from the entry points if its cost or compatibility impact is unacceptable. Compare each phase against the subprocess tests and rerun the benchmark on the same machine to assess its cost.

## Reproduce the CLI benchmark

Install with the checkout's lockfile and run from the repository root.

```sh
bun install --frozen-lockfile
bun scripts/benchmark-cli.ts
```

To compare against another checkout with dependencies already installed, pass its CLI entry point as the first argument. The second argument sets the number of measured runs per scenario and executable.

```sh
bun scripts/benchmark-cli.ts /path/to/baseline/packages/cli/index.ts 30
bun scripts/benchmark-cli.ts packages/cli/index.ts 30
```

The harness builds two executables, one with Bun's default compile settings and one with `--bytecode` (what `bun run build` ships; see 0002-cli-startup.md), measures each executable's file size in bytes, and times fresh processes for help, version, hub-summary JSON and `list --json` against a disposable empty hub. It runs three warmups for each scenario and reports nearest-rank p50 and p95 wall times in milliseconds. These are fresh processes with warm filesystem caches. Compare repeated runs under similar system load.

The pre-Effect baseline was taken at `413cbf2765ea21a3b209f9f2e8f50549129b77e6` with Bun 1.4.5 on Linux x64 (AMD Ryzen 5 5500U), with 30 samples per scenario. The compiled executable was **109,586,608 bytes**.

| Scenario | Source p50 | Source p95 | Compiled p50 | Compiled p95 |
| --- | ---: | ---: | ---: | ---: |
| Help | 48.11 | 61.55 | 30.23 | 54.19 |
| Version | 39.05 | 58.79 | 29.48 | 54.52 |
| Hub summary JSON | 59.69 | 68.27 | 29.00 | 53.38 |
