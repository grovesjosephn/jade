# Logs, traces and metrics

Off by default. `JADE_LOG_LEVEL=debug|info|warn|error` writes JSON lines to stderr;
`JADE_OTLP_ENDPOINT` (or `OTEL_EXPORTER_OTLP_ENDPOINT`) exports traces and metrics over
OTLP/HTTP, and never logs. The code is in `packages/cli/src/runtime/`.

## What leaves the process

| | App and workspace names | Paths, URLs, branches, arguments, error messages |
| --- | --- | --- |
| Logs (local stderr) | yes | no |
| Spans (exported to the endpoint you set) | yes (`jade.app`, `jade.workspace`) | no; a failed span has only the error's tag |
| Metrics (exported) | no | no |

A workspace is usually on a branch of the same name, so its name can tell someone the
branch's. Clones used without a hub are named after their directory.

## Logs

Two kinds of program aren't logged, traced or counted as processes, because they get the
terminal or run your own command: what `jade exec` runs (it has a `jade.exec.app` span per
app, without the command) and the `tmux attach-session` that `jade open` hands the terminal to.

- `debug`: one line per program jade runs (`ran git show-ref`), with `app`, `workspace`,
  `command`, `program`, `subcommand`, `outcome`, `exit_code` and `duration_ms`.
- `info`: one `command finished` line, with `outcome`, `duration_ms`, `processes` (how many
  programs it ran), `unexpected_failures` (how many of those failed unexpectedly),
  `process_ms` (their total time, more than `duration_ms` when they ran in parallel) and
  `error_tag` when the command failed.
- `warn`: only programs that failed unexpectedly. A healthy hub logs nothing here.

A program's `outcome` is one of:

- `ok`: exit 0.
- `expected_nonzero`: the call asked a question and this exit means "no" (no such ref, no
  origin configured). Logged at `debug`, and the span is OK.
- `nonzero`: any other exit. Logged at `warn`, and the span has error status.
- `spawn_failed`: it couldn't be started (exit 127). Treated like `nonzero`.
- `killed`: the command was cancelled while it ran.

A caller declares the answer with `expected` (`exits(1)`, or `exitSaying(128, /.../)` when
the program uses one code for the answer and for real errors). It never changes the
result or error the caller gets.

## Metrics

| Metric | Labels | Question |
| --- | --- | --- |
| `jade_command_duration_ms` (histogram) | `command`, `outcome` | How slow is each command, how often does it run, and how does it end? |
| `jade_process_total` (counter) | `command`, `program`, `subcommand`, `outcome` | How many programs does a command start, and which? Divide by the command histogram's count for a per-run figure. |
| `jade_process_duration_ms` (histogram) | `program`, `subcommand` | Which programs are slow? |
| `jade_error_total` (counter) | `command`, `tag` | What goes wrong, and in which command? |
| `jade_backend_call_total` (counter) | `service`, `method`, `outcome` | Which jade operations fail even when the command copes, or are called more often than they should be? |

- `command` is the command (`workspace new`), or `mcp <tool>` in the MCP server, or `none`
  for a program an embedder runs without naming it.
- `program` is `git`, `gh`, `herdr`, `hc`, `tmux` or `rex`, else `other`: a binary set with
  `JADE_GIT_BIN` or similar can be named anything. Logs and spans have its file name.
- `subcommand` is one jade knows it runs, else `other`.
- `tag` is the tag of the error that ended the command, or `UnexpectedExit` / `SpawnFailed`
  for a program that failed, whether or not the command went on. The errors:
  - `CommandFailed`: jade refused, or explained a failure in its own words.
  - `HubNotFound`: not in a hub, or not anywhere jade works.
  - `ProcessFailed`: git failed. `FileError`: the operating system refused a file operation.
    `ConfigError`: `jade.json` isn't valid JSON. `BackendError`: any other failure of a call.
  - `RequestError`: the MCP server turned a request down.
  - `Defect`: a bug in jade.

With logging and OTLP both off, a command records only its own duration and error, in
memory, and nothing per process or backend call.

## Saying what work is for

`withWork({ app, workspace })` (Effects) and `inWork({ app, workspace }, fn)` (Promise code),
from `runtime/run-context.ts`, set the names for everything beneath them. Wrap the body of
any new loop over apps in one of them.
