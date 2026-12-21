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
| `jade_doctor` | `{"name":"feature"}` | Preview repairs. Always runs in dry-run mode. The workspace name is optional. |
| `jade_new` | `{"name":"feature","apps":["api"]}` | Create a hub workspace with the specified apps. Call again with `{"name":"feature","apps":["web"]}` to add another app. |

The optional `jade_list` filter takes a nonempty array of exact app names.
If no app matches, the result has an empty `targets` array.

Only `jade_new` writes to the project. It requires a workspace name and a
nonempty list of existing hub apps. It can create directories, Git branches
and worktrees, and may copy `.env` files. Review the name and app selection
before approving a call. The response lists newly added apps in `apps`,
existing selections in `present` and individual failures in `failed`. Check
`failed` even on success because some worktrees may have been added.
Tools accept no path overrides. Jade can discover parent hubs and linked
worktrees outside the starting directory. Use a trusted client and project
because results can include absolute paths, branch names and commit IDs.
