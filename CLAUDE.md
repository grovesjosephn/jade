# jade

A Bun/TypeScript CLI for multi-repo hubs built on git bare repos and worktrees. The CLI is `packages/cli`; `packages/herdr-tui` is the herdr-tui terminal plugin, and `packages/herdr-app/mods/jade` is a herdr-app mod (install with `packages/herdr-app/install.sh`, check with `herdr-app check`) (herdr-tui is the `herdr` multiplexer; herdr-core, driven by the `hc` CLI, is the separate terminal runtime; call it herdr-core in code and docs, `hc` only for the command itself).

## Glossary

The full glossary is [GLOSSARY.md](GLOSSARY.md). The terms that matter most:

- **Hub**: the directory holding `.bare/` and `jade.json`. Code calls it `hub` (`findHub`, `resolveHub`); the flag is `--hub <path>`.
- **App**: one repository. It has a bare clone at `.bare/<app>` and an entry in `jade.json`.
- **Workspace**: a directory with one worktree per app. `main/` is the workspace on each app's default branch; every other workspace is `workspace/<name>/`, usually on branch `<name>`. Code calls it `workspace` (`ResolvedWorkspace`, `getWorkspacePath`), and the `jade workspace …` commands manage them. Before 0.4 this was a "group" and the hub was the "root" or "workspace root".
- **Published**: the app has an `origin` remote. Apps made with `jade create` aren't published until `jade publish`.

Old names that stay on purpose, for compatibility: the `-g/--group` and `--groups` flags, the `.jade-group.json` file, the `JADE_GROUP`/`JADE_ROOT` env vars (set beside `JADE_WORKSPACE`/`JADE_HUB`), the `root`/`groups`/`group` JSON keys (printed beside `hub`/`workspaces`/`workspace`), and the deprecated `-w/--workspace` (for `--hub`) and `status --root` (for `--summary`). Don't add new uses of the old names.

## Where things go (`packages/cli/src`)

- `commands/`: one file per CLI command, and the path matches the invocation (`commands/workspace/add.ts` is `jade workspace add`). A command with subcommands is a folder whose `index.ts` registers them. Every command is also registered in `packages/cli/commands.ts` (`index.ts` only runs it), with a copy of its `meta` so help never imports a command; `commands.test.ts` checks the copies.
- `core/`: jade's own concepts: the directory layout (`layout.ts`), finding the hub (`hub.ts`, including the shared `hubArgs`), config, workspaces and their metadata (`workspace.ts`, `workspace-meta.ts`), health checks, `.env` handling. No prompts and no `process.exit`. Find the current workspace with `currentHubWorkspace` (or `requireWorkspace`, which defaults to `main`), never from the path alone (`getCurrentWorkspace`): a Git checkout jade didn't make can sit under `workspace/`. Check `directCheckoutProblem` before putting anything in a workspace directory.
- `adapters/`: wrappers around external programs and the filesystem (git, gh, fs, herdr-tui, herdr-core, Rex, tmux). Commands receive these through injectable backends so tests can pass in fakes from `test/`.
- Output: commands take `intro`, `outro`, `cancel`, `log` and `spinner` from `adapters/ui.ts`, never from `@clack/prompts` directly. It renders clack in a terminal and plain tagged lines otherwise (`JADE_PLAIN=1|0` forces either), and a command with `--json` calls `setJsonMode(asJson)` at the start of `run` so only its JSON reaches stdout. Interactive prompts still come from clack, behind `canPrompt()`, and need a flag-based way around them.
- `runtime/`: the Effect v4 runtime every command runs in. `services.ts` puts each backend (git, fs, config, discovery, worktrees, herdr-tui, herdr-core) behind a `Context.Service` with Effect methods and an instrumented Promise `.backend` for core code; `errors.ts` has the typed failures (`CommandFailed` is a refusal: message, exit code, diagnostics); `runtime.ts` has `runCommand` (the citty boundary: root span, metrics, Ctrl-C/SIGTERM interrupt and child-process kill, then print and exit) and `runJade` for embedders; `observability.ts`/`otlp.ts` do logging (off unless `JADE_LOG_LEVEL` is set; JSON on stderr; allowlisted keys) and optional OTLP export (`JADE_OTLP_ENDPOINT`; tags only, never error messages). The MCP server and other embedders import only `runtime/index.ts`. A command written as an Effect program fails with `CommandFailed` instead of calling `cancel` and `process.exit`, and is wrapped with `effectCommand`; `lazyCommand` (from `commands.ts`) puts every other command behind `runCommand` through `wrapCommandTree`. Per-call spans and metrics are skipped in a CLI run with logging and OTLP off (`Instrumented`); `runJade` always records them. Import Effect module by module (`effect/Effect`), never the `effect` barrel or Schema: startup pays for every module loaded.
- `bundled-skills/`: the skills `jade skills install` ships. The skill text itself lives in `packages/cli/skills/`.
- Commands must not import from each other. Logic that two commands share goes in `core/` or `adapters/`.

## Checks

Run from the repo root: `bun test`, `bun run typecheck`, `bunx knip`. One mock-filesystem test (`listDirectories excludes removed children`) fails on machines where `/root` isn't readable; it's a known failure.

The copies of the skills under `.claude/skills/` and `.cursor/skills/` are generated by `bun packages/cli/index.ts skills install`. Edit `packages/cli/skills/` and reinstall. The exception is `.claude/skills/improve-codebase/`, which is maintained by hand.
