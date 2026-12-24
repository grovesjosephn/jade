# Changelog

Notable changes to `jade`, a CLI for managing multi-repo development hubs built on git bare repos + worktrees. Releases are tagged from `v0.3.0` on, and each heading is `packages/cli`'s `package.json` version; earlier entries are untagged and grouped by rough date.

## Unreleased

- `JADE_LOG_LEVEL` and OTLP output say which app and workspace each program ran for, and tell ordinary "no" answers from git (`expected_nonzero`, `debug`) from failures (`warn`). The `command finished` line counts the programs a command ran, their total time and how many failed.
- Metrics: process metrics carry the command and subcommand, `jade_error_total` counts failures by tag, and `jade_command_total` is gone (`jade_command_duration_ms` now has `outcome`, and its count says the same). See [`docs/observability.md`](docs/observability.md).
- A failure inside a command is counted by what failed (`ProcessFailed`, `FileError`, `ConfigError`, `BackendError`, `HubNotFound`) where it used to be a `Defect`, which now means a bug in jade. What commands print and their exit codes are unchanged. The MCP server uses the same tags, in place of `GitFailure` and `OperationFailed`.
- For code embedding `runtime/index.ts`: `core(name, (b) => ...)` runs a Promise-based core function with jade's backends, and replaces the services' `.backend`. `runJade` rejects with the error a call threw, also for a direct service call (it was `BackendError`), and with `HubNotFound` outside a hub (it was `CommandFailed`). `runJadeExit` has the typed failure. The `*Effect` command programs (`listEffect`, `statusEffect`...) are no longer exported: call the functions in `core/` (`status-report.ts`, `doctor.ts`, `workspace-create.ts`) through `core`. See [decision 0003](docs/decisions/0003-effect-boundaries.md).
- `status`, `doctor` and `list` start fewer git processes: `status --json` and `doctor` take four per app instead of eight (three when `jade.json` names its default branch), `status` three instead of five, and `list` one per worktree plus one per app. Before a hub, `status` and `list` no longer ask twice what kind of repo a directory is or which worktrees a clone has.
- A branch that shares its name with a tag is shown as `main`, not `heads/main`, and is no longer reported as drift.
- `jade doctor` leaves an app alone when a checkout would abandon something: an unfinished rebase or merge, or commits on no branch. It no longer overwrites a worktree's own `.env` files, reports what is really checked out when git fails partway, and carries on with the other apps after one fails. Cancelling lets the fix in progress finish.
- `jade update` carries on when an app's remote can't be inspected, and `jade workspace update` says which step failed.
- `jade new` records worktrees git made before reporting a failure, `jade workspace remove` lists one that is already gone, and `jade fork` no longer calls work lost or moved when only cleaning up the stash failed.
- MCP `jade_new` recovers like `jade new` when no app could be added: worktrees git made before reporting a failure are recorded in the workspace's metadata and named in the error, other leftover files are named and left alone, and git's error is no longer replaced by `ENOTEMPTY`.
- [`verification/`](verification/README.md) has Blood models of these six commands. `bun run verify:replay` replays their scenarios.

## 0.6.0 — 2026-12-20

Packages: CLI 0.6.0, herdr-app mod 0.4.0, herdr-tui plugin 0.2.1.

### Added

- `jade list --app <name>` limits the listing to one app; repeat the flag for several. Targets without a matching app are left out, and only matching apps count towards dirty state.
- `jade doctor --adopt` records the apps an older partial workspace holds as its subset (`.jade-group.json`, `kind: "subset"`), so `status` and `doctor` stop reporting the hub's other apps as missing. Add `--dry-run` to preview it. Existing metadata is never replaced, even when jade can't read it, and `main/` is never adopted.
- An MCP server ([`packages/mcp`](packages/mcp/README.md)): `jade_context`, `jade_list`, `jade_status` and `jade_doctor` read, `jade_new` creates workspaces, and `jade_doctor_adopt` records a partial workspace's subset. `jade_doctor` is always a dry run and takes `adopt` to preview adoption; `jade_doctor_adopt` needs an explicit workspace and `confirm: true`, and writes only the metadata file.
- `JADE_LOG_LEVEL` turns on structured logs (JSON on stderr) and `JADE_OTLP_ENDPOINT` exports traces and metrics over OTLP. Both are off by default.
- Bare `jade` prints the Jade logo and then the help, exiting 0; it used to print the help and exit 1 with "No command specified". `jade --help` shows the logo only in a terminal. It's in color on a UTF-8 truecolor terminal and ASCII otherwise (`NO_COLOR` and `JADE_PLAIN=1` count), with a smaller icon or nothing when the terminal is too narrow. No other command prints it.

### Changed

- Every command runs on [Effect](https://effect.website) v4. Ctrl-C and SIGTERM now cancel the programs a command started and let it undo or record what it had half done before it exits. Output, `--json` shapes and exit codes are otherwise unchanged.
- The compiled binary starts faster: it ships as a bytecode build, and a command is loaded only when it's used. Measured against 0.5.0's build, `--help` went from 31 to 8 ms, `list --json` in a nine-app hub from 80 to 63 ms, and `status --json` there from 73 to 59 ms. Run from source, `--help` is faster too, but `list` and `status` are about 40 ms slower. See [`docs/decisions/0002-cli-startup.md`](docs/decisions/0002-cli-startup.md).
- **Git checkouts jade didn't make are never treated as workspaces**, whether one sits directly at `workspace/<name>/`, is `main/` itself, is beside a workspace's apps, or is elsewhere in the hub (`<hub>/notes/`):
  - Inside one there is no current workspace. `exec`, `open`, `workspace update`, `fork` and `doctor` stop and ask for a workspace instead of guessing one or falling back to `main`. `status` shows the hub, `add` and `create` put a new app in `main/` only, and `doctor --dry-run` checks every workspace. Naming a workspace works as before.
  - `new`, `add`, `create`, `import` and `review` refuse to put a worktree inside one, and `open` refuses a name that isn't a workspace.
  - `update`, `workspace remove -d` and `checkout --app` no longer run git in a source directory that happens to be named like an app, which acted on the checkout around it.
  - An app's worktree nested in one is listed as unmanaged. It used to be left out of `jade list` altogether.
- `jade remove <app>` refuses without `-f` when the app has worktrees made by hand, and names them. It also checks detached worktrees for uncommitted changes; they used to be skipped, and left behind broken.

## 0.5.0 — 2026-12

Packages: CLI 0.5.0, herdr-app mod 0.4.0, herdr-tui plugin 0.2.1.

- jade works without a hub. In an ordinary clone or a folder of clones, it works out the stage (solo, parallel, multi or folder) from the current directory, and `jade status` names it (`stage` in `--json`; outside a hub, `view: "standalone"` with no `hub` key). See `docs/design/journey.md`.
- `jade new <name>` (also `jade workspace new`) creates a workspace. Outside a hub it goes beside the clones it uses, at `<parent>/<name>/<repo>/`, each repo on a new branch from its default branch (`origin/HEAD`, else `main`, else `master`), with a `.jade-group.json` marker (`kind: "standalone"`). Your clones are never switched or touched. In a hub it now also prints the workspace's path on stdout.
- `jade fork <name>` creates a workspace from the current branches and moves your uncommitted work into it: staged, unstaged and untracked changes, leaving the source clean on its branch. It works in a hub (from `main/` it asks which apps) and outside one.
- When `jade new` or `jade fork` refuses, it prints a code and the reason (`[JADE_E001]` through `[JADE_E004]`), and a fix where there is one, the first of jade's errors to use [nostics](https://nostics.dev) diagnostics. Fixed: in a repo with no commits yet, they suggested `--from`, which can't help; they now say to make a first commit.
- `jade add <repo>` works without a hub: inside a jade workspace it brings another repo into it, as a clone beside the workspace's clones (`web`, `../web`) or a URL cloned there first (`--name` picks the folder). The repo gets a worktree on the workspace's branch, and the workspace grows from one repo to several. `jade workspace add --repo <name>` does the same for an existing clone.
- `jade list` shows every worktree in view (jade's workspaces and ones made by hand, listed as unmanaged), and `jade switch [target]` moves the shell into one (`<name>`, `<name>/<app>`, `^`, `-`, `<app>@<branch>`, or a picker). `jade shell install` adds the wrapper that lets `switch`, `new` and `fork` change directory; without it they print the path.
- `jade workspace add <name>` is deprecated (a warning on stderr): use `jade new <name>`. At 1.0 it will add a repo to the current workspace; `jade workspace add --repo <app>` does that now. `jade add --new <name>` is the same as `jade create <name>`. `jade remove <app>` warns, inside a workspace, that at 1.0 it will only take the app out of that workspace.
- `jade workspace remove` no longer forces anything: it refuses, touching nothing, while a worktree has uncommitted changes (`-f` to override), removes worktrees without `git worktree remove --force`, and deletes the directory only when nothing else is left in it (a stray `.DS_Store` doesn't count). Outside a hub it only removes directories carrying jade's marker. The herdr-app mod's delete button passes `--force`.
- Fixed: an existing branch checked out into a new worktree kept getting its upstream reset to `origin/<name>`; it now keeps the one it has.
- Git ≥ 2.31 is now required (for `git rev-parse --path-format=absolute`).

- `jade open` works in a Rex terminal (`REX_BLOCK` set): the workspace becomes a Rex session labeled with its name, with a root window plus one window per app, and jade switches the Rex app to it (Rex.app needs Remote Control turned on; without it jade creates the session and says to pick it). An existing session with that label is reused. herdr-tui and a tmux client still win when jade runs inside them, and `--tmux` still forces tmux.
- `jade status` shows when an app's branch is behind the app's default branch: `[behind 3]` in the text view, and `base` (`ref`, `behind`, `ahead`, `related`), `defaultBranch` and `originUrl` (credentials masked) per app in `--json`, with a `behind-default` item in `attention[]`. The count comes from the last fetch, since `status` doesn't use the network; `jade update` refreshes it. `jade doctor` doesn't report it. The herdr-app mod shows it as a "behind N" pill (and "N behind origin" on main's card). Not covered: whether a branch is behind its own upstream, and whether `origin`'s URL is the one you expect.
- `jade status` also flags an `origin` that looks like the wrong repository (`[origin?]`, `origin-mismatch` in `attention[]`): the worktree's branch shares no history with `origin/<default branch>`, or a published app's origin has no such branch. `jade doctor` reports this but leaves the remote for you to fix. The herdr-app mod shows an "origin?" pill and counts it as a problem. The text view now makes a few local git calls per app instead of one.
- `jade status` and `jade doctor` only check `main/` for branch drift now. In any other workspace, an app's branch can differ from the workspace name: jade still creates it with that name, but switching or renaming it afterwards is no longer reported as `[drift]`, and `jade doctor` no longer checks the workspace-named branch back out.
- `jade workspace add` with only some of the hub's apps (`--apps`, or a partial pick at the prompt) now records them in `.jade-group.json` (`kind: "subset"`). `jade status` and `jade doctor` no longer report the other apps as missing, and `jade doctor --add-missing` no longer creates worktrees for them. Apps added to the workspace later are added to the list. Workspaces with every app, and ones created before this change, keep the default shape.
- **Breaking:** `jade exec` no longer starts a shell on its own. A single quoted argument with spaces used to be run through `sh -c` implicitly; now it is refused with a hint, and a shell command needs `--shell` (`jade exec --shell -- "a && b"`). Everything else runs as before, directly with no shell.
- jade starts git, gh, tmux and herdr-tui as plain programs with an argument list (`Bun.spawn`), not through Bun's shell, and with stdin closed. git runs with `GIT_TERMINAL_PROMPT=0` (an HTTPS remote that needs a password now fails instead of prompting; use a credential helper or SSH) and English messages (`LC_MESSAGES=C`), gh with `GH_PROMPT_DISABLED=1`; `JADE_GIT_BIN` and `JADE_GH_BIN` pin which executables are used.
- `jade import` and `jade import --check` run git in the source clone with `core.fsmonitor` and `core.hooksPath` overridden, so a `core.fsmonitor` or hooks setting in a clone from outside your org can't make git run a program. Filter drivers (`filter.*`) and textconv/external diff in such a clone are not covered and can still run during the check.
- Fixed: `jade import --check` and `--remove-source` treated a failed git command as "nothing found", so a source git couldn't read could be reported safe and deleted. A failed check now blocks removal ("couldn't check").
- Fixed: `jade workspace remove` took any name as a path, so `..` or an absolute path was deleted recursively. Workspace names (`workspace add`/`remove`), app names (`add`), review tickets, and branch, `--from` and `--url` values are validated: plain names only, and nothing git could read as an option.
- Credentials embedded in a clone or publish URL (`https://user:token@host/...`) are no longer shown in messages or errors.

## 0.4.0 — 2026-11

Packages: CLI 0.4.0, herdr-app mod 0.3.0, herdr-tui plugin 0.2.0.

### Renamed: root → hub, group → workspace

jade's two levels now have one name each. The folder with `.bare/` and `jade.json` is the **hub** (it was the "root" or "workspace root"), and a folder of app worktrees, `main/` or `workspace/<name>/`, is a **workspace** (it was a "group"). Messages, help, docs, skills and the herdr-app and herdr-tui packages all use the new words. See [GLOSSARY.md](GLOSSARY.md).

What changes for you, and what keeps working:

- `--hub <path>` picks the hub on every command. `-w, --workspace <path>` still works but prints a deprecation warning on stderr. It will be removed in a later release, after which `--workspace` can name a workspace.
- `jade status --summary` forces the hub summary. `--root` still works, with a deprecation warning. (`--hub` couldn't be reused here, because it's the path flag.)
- **`jade status --json` reports the hub view as `view: "hub"`** instead of `"root"`. Scripts that check for `"root"` need to accept `"hub"` too. This is the one change that can't keep the old value alongside the new one. The herdr-app mod and herdr-tui plugin in this release accept both, so update them along with the CLI (`packages/herdr-app/install.sh` for the mod).
- `--json` output prints the new keys beside the old ones, so existing readers keep working: `hub` beside `root` (`status`, `doctor`), `workspaces` beside `groups` (`status`, `workspace list`, `doctor`), and `workspace` beside `group` (`doctor` entries, `import`). Read the new keys; the old ones will go with the deprecated flags.
- `jade exec` sets `JADE_WORKSPACE` and `JADE_HUB` as well as `JADE_GROUP` and `JADE_ROOT`.
- Plain `jade status` at the hub prints `hub:` instead of `root:`.
- Unchanged: the `-g/--group` and `--groups` flags (their values are workspaces), the `.jade-group.json` file (so older versions still read it), the herdr-tui plugin's action id `open-group`, and the herdr-app mod's saved `jade.root` setting and `root` prop (`hub` is also accepted).
- Internal: `workspaceRoot`/`findWorkspaceRoot` became `hub`/`findHub`, every group identifier became workspace (`ResolvedWorkspace`, `getWorkspacePath`, `core/workspace.ts`, `core/workspace-meta.ts`), and commands share one `--hub` definition and resolver (`core/hub.ts`).

### Fixed

- `jade --help` shows the real version. It was hardcoded and still said 0.2.0.
- `jade import` keeps a placeholder push URL such as `no_push` (set to block pushes) as written. A relative remote URL is only made absolute when it names something on disk; before, the placeholder became a path into the source repo.

## 0.3.0 — 2026-11

- `jade review <ticket>`: fetches every app, then builds `workspace/<ticket>/` with only the apps whose branch names (or, with `gh`, open PR titles) match the ticket, each checked out on its real branch with no placeholder branch. Matching is bounded, so `JADE-1` doesn't match `JADE-12`. Apps with several candidates are left out and reported until you choose with `--pick app=branch`. `--dry-run` and `--no-gh` are also available. A local branch left over from an earlier review is fast-forwarded to the PR's latest commit, and one that has diverged is left alone with a warning. This replaces the manual recipe in the `jade-review` skill.
- `jade workspace add --from <branch>`: start new branches from a branch, tag or commit. For a branch, it uses `origin/<branch>` when the local branch is only behind, and the local branch when it has unpushed commits instead of the bare repo's HEAD. New branches don't track the start point, so `git push` doesn't target it. An unknown start point skips that app instead of quietly falling back to HEAD.
- `jade exec [-g group] [--apps a,b] [-p] -- <cmd...>`: run a command in every app of a group, sequentially or in parallel, with `JADE_APP`, `JADE_GROUP` and `JADE_ROOT` set.
- `jade doctor`: applies the fixes `jade status` reports. It handles branch drift, detached HEADs, missing `.env` files and, with `--add-missing`, missing worktrees. It skips dirty worktrees and branches checked out elsewhere, supports `--dry-run` and `--json`, and exits non-zero while problems remain. Under `--dry-run` that includes anything it would fix, so it works as a check.
- `workspace add` (and `review`/`doctor`) now creates a branch that exists only on origin from `origin/<branch>`, tracking it. Previously it created an empty branch from HEAD, which missed branches pushed after the clone.
- `workspace add` now fails, and removes the new group directory, when no app could be added.
- `jade create <name>`: start a new repository locally, with an empty bare repo, a `main/` worktree with an empty first commit (so feature branches have something to branch off), and a `jade.json` entry. Run it inside a feature group and the app is added there too; `--groups a,b|all|none` overrides that. `--remote` publishes right away.
- `jade import <path>`: bring an existing local clone into the workspace. Its branches, tags and `origin/*` refs are copied into `.bare/<app>` without touching the network, and origin keeps pointing at the real remote (a clone with no origin imports as local-only). `main/<app>` is checked out on the default branch. The checked-out branch goes to `workspace/<group>/<app>` along with every uncommitted change: staged stays staged, unstaged stays unstaged, untracked files are copied, and `.env` is stored for the app. The group is named after the branch, and a branch like `feature/x` becomes group `feature-x`, with the real branch recorded in `.jade-group.json`. Work on the default branch or a detached HEAD needs `--group <name>` and goes on a new branch. Linked worktrees, submodules, repos with no commits and repos mid-merge or mid-rebase are refused. The source repo is never modified, and a failed import is undone.
- `jade import` keeps every remote, not just `origin`: each remote's fetch and push URLs, its remote-tracking refs and its `<remote>/HEAD`. A relative local-path remote is made absolute so it still resolves from `.bare/`. Whether the app counts as published still depends only on `origin`.
- `jade import <path> --check` compares a source clone with its import and lists what deleting the source would lose. Blockers are branches, tags or remote refs whose objects are missing, a detached HEAD, stashes, uncommitted or untracked files whose content is in neither the bare repo nor its worktrees, untracked nested repos, submodules with local work, and linked worktrees. Notes are ignored files with sizes, hooks, per-repo git config and remotes that differ. It exits 1 on any blocker. `--remove-source` reruns the check and deletes the source only if there are no blockers. Every import now ends with the same report, replacing the generic "you can delete it" message and the separate stash and worktree warnings.
- `jade import --json` prints one JSON object instead of text: the mode (`import`, `check` or `remove-source`), the app, source and bare repo paths, `main` and `group` (path, branch, whether the branch is new), carried work, remotes, whether the app is published, and the check (`safeToRemove`, `blockers`, `notes`, the raw `check` data, and for `remove-source` whether it `removed` the source). It also includes `next`, the commands to run next. `--check` still exits 1 on blockers, after printing the object. Errors go to stderr as `{"error":{"message":...}}`, so stdout stays empty. `doctor --json` and `workspace list --json` now keep error messages off stdout the same way.
- Plain output for agents and scripts: when stdout isn't a terminal, every command prints plain lines instead of clack's boxes. There are no escape codes, spinner frames or spacer lines, and each line starts with a tag (`ok`, `info`, `warn`, `error`, `done`, or `-` for a step). The wording matches the terminal output, and errors go to stderr. `JADE_PLAIN=1` forces plain output, and `JADE_PLAIN=0` forces the terminal look. `jade workspace add` without `-a` or `--apps` and no terminal now stops with a hint instead of waiting on a prompt nobody can answer.
- `jade publish <app>`: create the remote for a local-only app with `gh repo create` under `orgUrl`, or push to an existing empty repo with `--url`. It sets the same fetch refspec and upstream tracking `jade add` sets up. If the push fails, the app is left local-only so you can retry.
- Guards for work that exists only on disk. `jade remove` now refuses to delete an app that was never published, has unpushed commits, or has uncommitted changes, unless you pass `-f`. `jade workspace remove -d -f` no longer force-deletes unmerged branches of unpublished apps. `jade update` and `jade workspace update` skip unpublished apps, and `jade review` doesn't fetch them or search them for PRs. `jade status --json` flags them with the attention kind `unpublished`, which `jade doctor` ignores.
- `jade status`: the `main` group now expects each app's default branch (e.g. `develop`), not a branch literally named `main`. The missing-worktree fix now names the app (`jade workspace add <group> --apps <app>`). Review groups are checked against their recorded branches.
- The herdr plugin package is now `packages/herdr-tui` (`jade-herdr-tui-plugin`), and jade's messages and docs call the multiplexer herdr-tui, to tell it apart from herdr-core (`hc`). Nothing to change in your setup: the plugin id (`josephgroves.jade`), the `herdr` binary, the `HERDR_*` variables and the `herdr` key in `jade status --json` stay the same. If you linked the plugin from a local checkout, re-link it from `packages/herdr-tui`.
- A herdr-app mod (`packages/herdr-app`): one card per group with its apps' branches, changes, drift and missing worktrees, the agents working in each, and buttons to open the group as a space (a root tab plus one tab per app), run `jade doctor`, run `jade update`, or create a group. Install with `packages/herdr-app/install.sh`.
- herdr-app mod 0.2.0: the jade panel shows each group's own apps. main's card lists no apps and is just a way to open it, and other groups list only the apps they have a worktree of instead of every app marked "missing". The cards have a clearer hierarchy: main first, then "Groups" and "Reviews" headings, a bold name over a summary line with one status dot (in place of the left stripe), app rows with the branch right-aligned, and an accent border on the shown group. The jade icon follows the layout's accent color.
- `orgUrl` in `jade.json` can be a bare GitHub owner (`myorg`) or `host/owner` (`gitlab.com/myorg`); both are read as https URLs. Before, `jade publish` refused a bare owner with "No usable orgUrl", and `jade add <name>` built a relative path from it.
- `jade workspace remove -d` only reports apps that have the branch locally. Before, every app without the branch was listed as "Skipped (unmerged changes)". "Unmerged" now means git said the branch isn't fully merged; any other refusal, such as the branch being checked out in another worktree, is reported with git's reason.
- Internal: a herdr-core adapter, `adapters/herdr-core.ts` (it drives the `hc` CLI), for starting, listing, messaging, reading, waiting on and killing herdr-core terminals. No command uses it yet.

## 0.2.0 — 2026-08

- `jade workspace add --apps app1,app2` — pick an explicit, non-interactive list of apps to add, instead of `--all` or the interactive prompt. Used by the `jade-review` skill to scaffold ticket-scoped workspaces with only the relevant apps.
- `jade skills install` can now target Claude Code (`.claude/skills/`) as well as Cursor (`.cursor/skills/`), with `--target cursor|claude|all` (auto-detected by default) and `--scope project|user` (install into the home directory for use across all projects).
- Added the `jade-review` skill: a recipe for assembling a `workspace/<ticket-id>/` group containing only the apps with a matching branch or PR for a given ticket.
- `jade workspace update` — merge each app's latest default-branch changes into a workspace group.
- Internal refactor for cleaner dependency-injection seams (`GitProcessRunner`/`GitError`, `fs-backend`, `config-backend`) so commands are easier to test and extend.

## 0.1.2 — 2026-08

- `jade status` made contextual — reports a root summary outside a workspace, or a per-app report when run inside one; added `--json` output and an `attention[]` list of detected problems with fix-it commands.
- Fixed bare-clone fetch ordering so worktree upstream tracking resolves correctly, and fixed newly-added repos only landing in `.bare/` + `main/`.

## 2026-07

- Two-way [herdr](https://herdr.dev) terminal multiplexer integration (`herdr/` package): `jade open` turns a workspace group into a herdr workspace with a root tab plus one tab per app, plus a quick workspace-switcher pane.
- Dependency updates.

## 2026-05

- Added `.env` sync: a dedicated command plus auto-copy of `.env` files when adding apps to a workspace.

## 2026-03

- Introduced bundled agent skills: `jade skills install` copies skill docs (e.g. `jade-workspace`) into a project so coding agents understand the jade layout; skill text is embedded at build time so compiled binaries need no external `skills/` folder.
- Renamed "worktree" command family to "workspace" for clarity.
- Reworked workspace management with interactive (Clack) prompts and the current `main/` + `workspace/<name>/` directory layout.
- Reworked `jade status` output to be plain and machine-readable.

## 2026-02

- Initial version of `jade`: a CLI for managing multiple git repos as worktree-based workspaces (bare clone once under `.bare/`, checkout branches as worktrees).
- Added core commands: `add`, `remove`, worktree/workspace management, and branch/checkout handling.
- Introduced the `GitBackend` interface so git plumbing can be swapped for a test fake — the basis for the project's test suite.
