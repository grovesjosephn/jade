# 0003: Where Effect stops, and how failures cross

Decided 2026-12-24.

## Decision

`commands/` and `runtime/` are Effect. `core/` and `adapters/` stay Promise code that throws, and takes its backends as arguments. There are two ways across, both in `runtime/services.ts`:

- One backend call: the service's own method, `yield* git.currentBranch(path)`.
- A core function: `yield* core("listBareRepos", (b) => listBareRepos(hub, b.fs))`. `b` holds every backend as Promises. The MCP server uses the same function.

Both fail with a `CallError`. `callError` (`runtime/errors.ts`) picks its tag once, there:

| Thrown | Tag |
| --- | --- |
| `GitError` | `ProcessFailed` |
| an error with an errno code (`EACCES`, `ENOENT`...) | `FileError` |
| a JSON syntax error from config or core code | `ConfigError` |
| any other `Error` | `BackendError` |
| `TypeError`, `ReferenceError`, `RangeError` | none: a defect |

The error as thrown is kept as `cause`. A command that has something to say about a failure uses `catchCall`, `mapCallError` or `callResult`, which hand it that error. One that doesn't lets it go, and the boundary (`runCommand`, `runJade`) rethrows the original, so users see the same output and Promise callers can still test for `GitError`.

## Why

Commands used to pass `git.backend` to core inside `attemptOrDie`, about 75 times. That made every failure a defect: a locked file and a bug in jade looked the same in the types, to handlers and in `jade_error_total`.

Core stays Promise code because it is mostly straight-line sequences of git and file calls, its tests pass in plain fakes, and scripts and the MCP server import parts of it directly. Converting it would touch most of the code without changing what a command can handle.

## When a defect is right

Only for a bug: something no caller could act on. Don't turn a call's failure into one with `Effect.orDie`.

The three bug types above are recognised by class, so a plain `Error` thrown for a broken invariant counts as `BackendError`.

`catchCall`, `mapCallError` and `callResult` also see a bug thrown inside a call. The handlers they replaced did, and rollbacks and per-app loops depend on it: `jade update` still finishes the other apps. A bug nobody handles stays a defect.
