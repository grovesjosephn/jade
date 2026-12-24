# Jade MCP server

Run `bun install` at the Jade repository root. Configure a local stdio client
with absolute paths to the server and the trusted project you want to inspect.

```json
{
  "mcpServers": {
    "jade": {
      "command": "bun",
      "args": ["/path/to/jade/packages/mcp/index.ts", "/path/to/project"]
    }
  }
}
```

The client starts and stops the process. For a manual launch from the repository
root, run `bun run mcp /path/to/project`. It waits for MCP messages on stdin.
Omitting the directory uses the server process's working directory.

## Tools

Each call reads the configured directory afresh. Successful results include
structured content and the same data as JSON text. Tool errors set `isError`.

| Tool | Example arguments | Behavior |
| --- | --- | --- |
| `jade_context` | `{}` | Discover the stage and current workspace. Hubs include app and workspace names. An unrelated directory returns `{"stage":"none"}`. |
| `jade_list` | `{"apps":["api","web"]}` | List targets containing any requested app. Only matching apps contribute to dirty state. Use `{}` for all targets. |
| `jade_status` | `{"name":"feature"}` | Inspect a workspace and its apps. Use `{"summary":true}` for a hub overview or `{}` for the default view. |
| `jade_doctor` | `{"name":"feature"}` | Preview repairs. Always runs in dry-run mode. The workspace name is optional. Add `"adopt":true` to also preview adopting a partial workspace. |
| `jade_doctor_adopt` | `{"name":"old","confirm":true}` | Record the apps a partial workspace holds as its subset. See [Adopting a partial workspace](#adopting-a-partial-workspace). |
| `jade_new` | `{"name":"feature","apps":["api"]}` | Create a hub workspace with the specified apps. Call again with `{"name":"feature","apps":["web"]}` to add another app. |

The optional `jade_list` filter takes a nonempty array of exact app names.
If no app matches, the result has an empty `targets` array.

Only `jade_new` and `jade_doctor_adopt` write to the project. `jade_new` requires a workspace name and a
nonempty list of existing hub apps. It can create directories, Git branches
and worktrees, and may copy `.env` files. Review the name and app selection
before approving a call. The response lists newly added apps in `apps`,
existing selections in `present` and individual failures in `failed`. Check
`failed` even on success because some worktrees may have been added.
If no app could be added the call is an error. Git can make a worktree and then
fail, in a `post-checkout` hook for example: the error then names what is in the
workspace, which Jade keeps and records.
Tools accept no path overrides. Jade can discover parent hubs and linked
worktrees outside the starting directory. Use a trusted client and project
because results can include absolute paths, branch names and commit IDs.

A Git checkout directly under `workspace/`, or beside a workspace's apps, isn't a
workspace. It's listed as unmanaged if it's a worktree of a hub app, and
`jade_new` and `jade_doctor_adopt` refuse its name.

## Adopting a partial workspace

A workspace made before Jade recorded subsets is expected to hold every app, so
the ones it lacks are reported missing. Adopting it records the apps it does hold.

1. Preview with `jade_doctor` and `{"name":"old","adopt":true}`. This matches
   `jade doctor old --adopt --dry-run --json` and writes nothing. An entry of
   kind `adopt` says how many apps would be recorded.
2. Apply with `jade_doctor_adopt` and `{"name":"old","confirm":true}`. Both
   arguments are required.

Applying writes `workspace/old/.jade-group.json` and nothing else. Unlike
`jade doctor --adopt`, it doesn't check out branches or copy `.env` files; repairs
still needed come back in `entries` as a preview. The result has `adopted: true`
and the recorded `branches`. When there's nothing to adopt it has
`adopted: false` and a `reason`: the workspace already has metadata (left as it
is, even if Jade can't read it), holds every app, or holds none. `main`, unknown
names, Git checkouts and symbolic links are errors.

## Cancellation and shutdown

Each call runs in its own Effect scope with a `jade.mcp/<tool>` span. Logs and
tracing are off unless `JADE_LOG_LEVEL`, `JADE_OTLP_ENDPOINT` or
`OTEL_EXPORTER_OTLP_ENDPOINT` is set. Logs go to stderr because stdout carries
the protocol. [What they contain](../../docs/observability.md); a tool call is
measured as the command `mcp <tool>`.

Cancelling a read kills the program it is running. `jade_new` and
`jade_doctor_adopt` calls share one queue and run one at a time. A queued one can
be cancelled. One that has started runs to the end.

The server shuts down when stdin closes or on `SIGINT` or `SIGTERM`. It drops
open requests without replying, drops queued writes, waits for a running one, then exits. A
second signal of the same kind ends it at once. A client that kills the process
after a timeout can still leave a workspace partly created.
