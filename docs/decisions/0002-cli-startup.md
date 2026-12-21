# Win back CLI startup after the Effect migration

## Context

Moving every command onto the Effect v4 runtime (0001) made every command slower to start. Measured on the same machine as 0001 (Bun 1.4.5, Linux x64, AMD Ryzen 5 5500U) against the pre-Effect baseline `413cbf2`, the compiled `help` took 31→39 ms, and in a real hub (9 apps, 43 git calls for `list`) `list --json` took 78→121 ms and `status --json` in `main/` took 73→128 ms. In source mode (`bun packages/cli/index.ts`), `--help` took 51→101 ms.

Profiling found three separate costs:

1. **Parsing the bigger bundle.** The bundle grew from 86 to 187 modules, mostly Effect. A default `--compile` binary parses its JavaScript on every start.
2. **Per-call instrumentation in a cold process.** Each git call made from Promise code went through two nested `Effect.runPromiseExit` fibers (the instrumented backend, then `runProcess`), each with a span, a metric update and an `AsyncLocalStorage` scope. JIT is cold in a CLI process, so this cost about 1.2 ms for each *sequential* git call. Nothing used the result: with `JADE_LOG_LEVEL` and OTLP unset, the spans and metrics were thrown away at exit.
3. **Help loaded every command.** To print the description of each top-level command, citty's top-level usage and its alias lookup resolve every subcommand. They do this for `jade`, `jade --help` and an unknown command. With lazily imported subcommands, that imported all 21 command modules and Effect.

## Decision

- **Ship a bytecode build.** `bun run build` (and so `install-global`) runs `bun build --compile --bytecode`. Bun precompiles the bundle to JavaScriptCore bytecode, so a start skips parsing. `skills-embed-compile.test.ts` builds both ways and checks the embedded skills text, and it also checks that the release script keeps `--bytecode`. `scripts/benchmark-cli.ts` reports both builds.
- **Skip per-call instrumentation when nothing can see it.** `runCommand` provides `Instrumented = telemetryEnabled()`, which is true only when there is a valid log level other than `none`/`off`, or an OTLP endpoint.
  - When it's false, an instrumented backend method is the plain call, and `runProcess` is the plain spawn given the run's `AbortSignal`. No span, metric or nested fiber is made, and Ctrl-C still kills the child.
  - Effect-native calls (`liftBackend`, `runProcessEffect`) keep their typed errors and interruption and drop the span and count.
  - The command's root span, its metrics and the "command finished" log line are unchanged.
  - `runJade` (MCP, tests, embedders) never sets the flag, so it always records everything, as `runtime/index.ts` promises.
- **Static top-level meta.** `packages/cli/commands.ts` registers each command with `lazyCommand(meta, load)`.
  - The stub answers `meta` from a copy, and loads the command the first time citty asks for its args, subcommands or run (wrapped by `wrapCommandTree` as before).
  - `jade`, `jade --help` and usage errors now import no command.
  - `commands.test.ts` checks every copy against the command's own meta. It also checks that a stub's usage is byte-identical to the loaded command's and that only the command used is loaded.
  - `index.ts` only calls `runMain(main)`, so the registry can be imported in tests.

- **Import the OTLP exporter only when an endpoint is set.** `observabilityLayer` loads `otlp.ts` through `Layer.unwrap` of a dynamic import. On the bytecode build this saved a consistent 1–1.4 ms on the hub summary, measured over 2×60 interleaved samples. The export is unchanged.

Measured and not kept:

- `--minify` made no measurable difference to start time.
- Not building the instrumented `.backend` copies in `servicesLayer`, and the rest of the layer construction, showed no difference.
- Dropping Effect modules from the bundle isn't possible: everything loaded is core runtime (`Effect`, `Layer`, `Metric`, `Cause`…).

## Results

Fresh processes, interleaved sample by sample (30–40 samples), p50 in ms (p95 in parentheses), on the real hub read-only (`GIT_OPTIONAL_LOCKS=0`). "Before" is the full migration before this work; "after" is this change. Every output (`--help`, `--version`, bare `jade`, an unknown command, subcommand help, `list`/`status` text and `--json`) is byte-identical to the baseline's, with the same exit codes.

Compiled:

| Scenario | Baseline | Baseline, bytecode | Before | Before, bytecode | After | **After, bytecode (shipped)** |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `--help` | 31.4 (55) | 13.2 (25) | 40.5 (63) | 14.4 (27) | 35.1 (58) | **8.3 (17)** |
| `--version` | 29.8 (54) | 13.7 (25) | 38.5 (59) | 9.6 (17) | 33.8 (59) | **9.9 (17)** |
| `list --json` (hub) | 80.2 (97) | 56.7 (90) | 122.7 (132) | 87.0 (113) | 95.9 (115) | **63.0 (71)** |
| `status --json` (in `main/`) | 72.5 (78) | 49.6 (69) | 127.5 (135) | 90.2 (120) | 94.4 (102) | **58.8 (87)** |
| `status --json` (hub root) | 30.4 (53) | 12.3 (24) | 50.1 (75) | 18.6 (36) | 49.5 (73) | **17.7 (35)** |

Source (`bun packages/cli/index.ts`). These runs are noisier: the machine's load rose during them, and repeated runs moved by up to 15 ms.

| Scenario | Baseline | Before | After |
| --- | ---: | ---: | ---: |
| `--help` | 58.3 (76) | 106.3 (124) | **39.1 (52)** |
| `list --json` (hub) | 103.2 (126) | 161.8 (179) | **142.8 (158)** |
| `status --json` (in `main/`) | 94.3 (106) | 168.3 (174) | **134.8 (144)** |
| `status --json` (hub root) | 57.7–68.8 | 95–110 | 95–113 (no change) |

Binary size: 109,590,704 bytes for the baseline, 112,728,240 for the shipped bytecode build (+3.1 MB, +2.9%).

Compared with what users had before Effect (the baseline's default build), the shipped binary is faster on every compiled scenario above. In source mode only help is faster than the baseline; `list` and `status` are still 40 ms slower. Compared with a bytecode build of the baseline, it's faster on help and version, about 6 ms behind on `list` and the hub summary, and about 9 ms behind on `status` in a workspace. In that last case the gap splits into about 4 ms loading Effect before the first git call, about 1 ms across the git calls and 2–3 ms of teardown.

`scripts/benchmark-cli.ts` (empty sample hub, 30 samples) reproduces the startup side. Its samples run one scenario after another rather than interleaved, so a single run is noisy: before/bytecode `--help` came out at 26 ms against 14 ms interleaved. Treat the interleaved tables above as authoritative. The p50 times, in ms, from one run each:

| Build | `--help` | `status --json` | `list --json` |
| --- | ---: | ---: | ---: |
| Baseline, default | 30.6 | 30.5 | 29.9 |
| Baseline, bytecode | 11.7 | 14.0 | 11.1 |
| Before, default | 38.9 | 51.4 | 52.5 |
| Before, bytecode | 26.4 | 17.1 | 18.3 |
| After, default | 35.0 | 48.3 | 49.6 |
| After, bytecode | 14.2 | 16.6 | 16.3 |

## Later: the logo

Bare `jade` now prints the logo and then the help, so its output no longer matches the baseline's. `index.ts` imports the artwork dynamically, and only for bare `jade` and for `-h` or `--help` in a terminal, so every other start, piped help included, does without it.

## Tradeoffs and risks

- **Bytecode is tied to the Bun version that builds it.** A `--compile` binary embeds that same runtime, so this only matters if jade is ever cross-built with `--target` from a different Bun. Bun keeps the source beside the bytecode and documents falling back to it on a mismatch, which would be slower but still correct. That fallback hasn't been tested here.
  - The shipped code uses no `import.meta`, `__dirname` or top-level await.
  - `bun run test:embed` covers the text imports.
- **Default CLI runs have less in-process telemetry.**
  - A command run without `JADE_LOG_LEVEL` or an OTLP endpoint no longer records per-call spans and metrics that nothing read.
  - Anything that wants them in-process has to go through `runJade`, or set one of those variables.
  - With either variable set, behaviour is unchanged. Against a local collector, `list --json` exports the same 179 spans, 43 of them `process.git`, before and after.
- **The meta copies in `commands.ts` can drift from the commands.** `commands.test.ts` fails if they do.
- **Source mode still pays to load Effect**, about 40 ms over the baseline for `status`, because Bun parses roughly 1.2 MB of Effect JavaScript on each start. `bin` points at `index.ts`, so `bun link` users see this. The installed binary doesn't.
- **Remaining gap on git-heavy commands** with telemetry off is about 6–10 ms (see above). The default (non-bytecode) build is still 15–20 ms behind the baseline's default build. A custom build that leaves out `--bytecode` gets those numbers.
