<div align="center">

<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/jade-color-dark.svg">
    <img src="docs/brand/jade-color.svg" alt="jade" width="342">
  </picture>
</h1>

**Multi-repo workspaces built on git bare repos and worktrees.**

Clone each repo once. Work on many branches across many repos at the same time.

![Bun](https://img.shields.io/badge/runtime-bun-f9f1e1?logo=bun&logoColor=black)
![TypeScript](https://img.shields.io/badge/lang-typescript-3178c6?logo=typescript&logoColor=white)
![Git](https://img.shields.io/badge/git-%E2%89%A52.31-f05032?logo=git&logoColor=white)
![Version](https://img.shields.io/badge/version-0.6.0-2e8b57)

[Why jade?](#-why-jade) ·
[Install](#-install) ·
[Quick start](#-quick-start) ·
[Layout](#-how-it-works) ·
[Commands](#-commands) ·
[herdr-tui, Rex & tmux](#-herdr-tui-rex--tmux) ·
[Agent skills](#-agent-skills) ·
[Development](#-development)

</div>

---

## ✨ Why jade?

A feature that touches a frontend, a backend, and a shared library usually means
juggling three clones, three branch switches, and a lot of `git stash`. jade turns
that into one command:

```bash
jade new feat-auth
```

That gives you `workspace/feat-auth/` with **every app checked out on a
`feat-auth` branch**, side by side, with `.env` files already in place. Your
`main/` checkouts stay untouched, so you can keep working on other branches
while a review is open.

- 🌱 **No hub needed to start.** In an ordinary clone, `jade new` puts a workspace right beside it. The hub comes later, if you ever need it.
- 🪶 **One clone per repo.** Every checkout is a `git worktree` of a single bare clone, so history is never duplicated.
- 🌿 **A workspace per branch.** A *hub* holds your apps; each *workspace* in it is a folder of those apps, all on one branch.
- 🧭 **Contextual.** Commands work out which hub and workspace you're in by walking up from your current directory.
- 🩺 **Self-diagnosing.** `jade status` flags branch drift, detached HEADs, dirty trees, and missing `.env` files, and suggests the command that fixes each one.
- 🖥️ **Terminal-native.** `jade open` turns a workspace into a [herdr-tui](https://herdr.dev) workspace, a Rex session or a tmux session, with one tab per app.
- 🤖 **Agent-ready.** It ships skills that teach Claude Code and Cursor how a jade hub is laid out.

## 📦 Install

Requires [Bun](https://bun.sh) ≥ 1.0 and Git ≥ 2.31 (jade asks git for absolute paths with `--path-format=absolute`).

```bash
bun install                 # install workspace dependencies

# Option A: compile a standalone binary to ~/.local/bin/jade
bun run install-global

# Option B: link the TypeScript entry point for development
cd packages/cli && bun link
```

Check the install with `jade --help`. To remove the compiled binary, run `bun run uninstall`.

## 🚀 Quick start

```bash
# 1. Create a hub and point it at your GitHub org
jade init ~/work/acme --orgUrl https://github.com/acme
cd ~/work/acme

# 2. Add repos by name (resolved against orgUrl) or by full URL
jade add frontend
jade add backend
jade add git@github.com:other-org/shared-lib.git --name shared

# 3. Start a feature: a workspace with every app on branch feat-navigation
jade new feat-navigation --all
cd workspace/feat-navigation

# 4. Hack, commit, push in each app as usual
cd frontend && git commit -am "nav" && git push -u origin HEAD

# 5. Check on everything
jade status

# 6. Pull in the latest main while you work
jade workspace update

# 7. Done? Remove the workspace (and its merged branches)
cd ~/work/acme
jade workspace remove feat-navigation -d
```

## 🌱 Without a hub

jade also works in an ordinary clone, or a folder of clones, with no hub at all.
It works out where you are and `jade status` names it: **solo** (one clone),
**parallel** (one clone with workspaces), **multi** (workspaces across several
clones) or **folder** (a directory of clones).

```bash
cd ~/code/api
jade new login        # ~/code/login/api on a new branch 'login' from main
jade fork spike       # ~/code/spike/api from the branch you're on, taking your uncommitted work with it
jade list             # the clone, jade's workspaces, and worktrees you made by hand
jade switch login     # cd there (after 'jade shell install')
jade switch ^         # back to the clone
jade workspace remove login
```

Workspaces go beside the clones they use, at `<parent>/<name>/<repo>/`, and carry
a `.jade-group.json` marker (`kind: "standalone"`). jade never switches your
clone's branch or touches its files. Run `jade new` in a folder of clones and it
asks which repos to use (or pass `--apps a,b`, or `-a` for all of them).
Worktrees you made yourself with `git worktree add` are listed as *unmanaged*:
you can switch to them, but jade never changes or removes them.

Inside a jade workspace, `jade add web` brings the clone `~/code/web` into it
(on the workspace's branch), and `jade add <url>` clones the repo beside the
others first. Commands that need a hub (`open`, `exec`, `doctor`, `update`,
`env sync`, `review`) say so for now. See
[`docs/design/journey.md`](docs/design/journey.md) for how the stages fit together.

## 🧱 How it works

Each repository is cloned **once**, as a bare repo, into `.bare/`. Every checkout
you work in is a git worktree of that bare repo. The folder that holds it all is
the **hub**, and each folder of checkouts sharing a branch is a **workspace**
(see the [glossary](GLOSSARY.md)):

```
acme/                       # the hub
├── .bare/                  # one bare clone per app (the real git data)
│   ├── frontend/
│   └── backend/
├── main/                   # the "main" workspace: each app on its default branch
│   ├── frontend/
│   └── backend/
├── workspace/              # every other workspace lives here
│   └── feat-navigation/
│       ├── frontend/       # on branch feat-navigation
│       └── backend/        # on branch feat-navigation
├── .env/                   # optional per-app env templates
│   ├── frontend/.env
│   └── backend/.env
└── jade.json               # workspace config
```

A few details worth knowing:

- **Hub discovery.** Any jade command run from inside the tree walks up until it finds `.bare/`, so you can run it from any workspace or app directory. Pass `--hub <path>` to point at a hub explicitly.
- **Upstream tracking.** `git clone --bare` leaves out the fetch refspec. jade adds it back and does an initial fetch, so new worktrees track `origin/<branch>` automatically.
- **Branch collisions.** Git won't check out one branch in two worktrees, and it can't hold both `test` and `test/x`. When either happens, jade creates a uniquely suffixed branch instead (e.g. `feat-x-a1b2c3d`) and says so. After a workspace is created, its apps can switch or rename branches freely; only `main/` is held to each app's default branch.
- **`.env` templates.** Files named `.env` anywhere under `.env/<app>/` are copied into new worktrees by `jade new` and `jade add`, and into every worktree by `jade env sync`, preserving paths relative to the app. For a monorepo, store `.env/monorepo/packages/api/.env` to populate `main/monorepo/packages/api/.env` and `workspace/<name>/monorepo/packages/api/.env`. Root templates (`.env/<app>/.env`) still work. Sync overwrites matching destination files and creates missing parent directories; unrelated files are left alone.

- **Checkouts jade didn't make.** A clone or `git worktree add` checkout placed directly at `workspace/<name>/` (or beside a workspace's apps) isn't a workspace. `jade list` shows an app's hand-made worktrees as *unmanaged* and `jade switch <app>@<branch>` goes to them, but jade puts nothing inside one, and commands that act on "the current workspace" ask you to name one when you run them from there.

### `jade.json`

`jade init` creates this file, and `add`/`remove` keep it up to date:

```json
{
  "version": "1.0",
  "orgUrl": "https://github.com/acme",
  "apps": [
    "frontend",
    { "name": "backend", "defaultBranch": "develop" },
    "shared"
  ]
}
```

| Field | Purpose |
|---|---|
| `orgUrl` | Lets you `jade add <repo-name>` instead of typing full URLs, and is where `jade publish` creates repos. Accepts `https://`, `ssh://`, scp-style `git@host:org`, a bare GitHub owner (`acme`, read as `https://github.com/acme`), or `host/owner` (`gitlab.com/acme`, read as https). |
| `apps` | The managed apps, in the order they were added. That order is also the tab order for `jade open`. |
| `defaultBranch` | Optional per-app override, set by `jade add --branch`. Otherwise jade detects it from the remote. |

## 🛠️ Commands

Every command that works in a hub accepts `--hub <path>` to target a hub other
than the one jade finds from your current directory. (`-w, --workspace <path>`
still works for now, with a deprecation warning.)

**Output for scripts and agents.** When stdout isn't a terminal, jade prints plain
lines instead of boxes and spinners: no escape codes, and each line starts with a
tag (`ok`, `info`, `warn`, `error`, `done`, or `-` for a step). Errors go to stderr.
`JADE_PLAIN=1` forces plain output and `JADE_PLAIN=0` forces the terminal look.
Commands that would prompt stop with a hint instead when there's no terminal.

### Setup

| Command | Description |
|---|---|
| `jade init <path> [--orgUrl <url>]` | Create a hub with `.bare/`, `main/`, `workspace/`, and `jade.json`. |
| `jade add <name\|url> [--name <app>] [-b <branch>]` | Bare-clone a repo into `.bare/`, check it out in `main/`, and register it in `jade.json`. Outside a hub, run it inside a jade workspace to bring a clone beside it (by name or `../path`), or a URL cloned there first, into that workspace. In a hub, run it from inside a workspace and the app also gets a worktree there, on the branch that workspace expects (with its `.env` copied in). An app that's already in the hub, added from inside a workspace, just gets its worktree there. |
| `jade add --new <name> [-b <branch>] [--remote [--public]]` | The same as `jade create <name>`. |
| `jade import <path> [--name <app>] [-b <branch>] [-g <workspace>]` | Move an existing local clone into the hub. Its branches, tags and origin are copied into `.bare/<app>`, `main/<app>` is checked out on the default branch, and the branch you were on (with its staged, unstaged and untracked changes, and its `.env`) lands in `workspace/<workspace>/<app>`. The workspace is named after the branch unless you pass `-g`. Uncommitted work on the default branch needs `-g <name>` and goes on a new branch of that name. The original directory isn't touched. `--check` lists what deleting it would lose (exiting 1 if anything would be), `--remove-source` deletes it only when nothing would, and `--json` prints one JSON object for scripts. |
| `jade create <name> [-b <branch>] [--groups a,b\|all\|none] [--remote [--public]]` | Start a brand-new repo locally: an empty bare repo in `.bare/`, `main/<name>` with one empty first commit, and a `jade.json` entry. Run it from inside a workspace and the app is added there too (or choose with `--groups`). No remote is created unless you pass `--remote`. The first commit needs a git identity (`user.name` / `user.email`). |
| `jade publish <app> [--url <url>] [--public] [--all-branches]` | Give a local-only app a remote. It runs `gh repo create <org>/<app>` (private by default) under `orgUrl`, or uses `--url` for an existing empty repo on any host. Then it pushes the default branch with tracking and sets up fetching the way `jade add` does. Other local branches are listed so you can push them yourself, or push them all with `--all-branches`. |
| `jade remove <app> [-f]` | Remove an app's worktrees from every workspace, delete its bare clone, and drop it from `jade.json`. It refuses when that would lose work: an app that was never published, commits that aren't on origin, uncommitted changes, or worktrees you made by hand. `-f` removes it anyway. **Changing at 1.0:** run inside a workspace, it will remove the app from that workspace only, and removing it from the hub will need `--hub` or the hub root. Until then it behaves as above and prints a notice on stderr inside a workspace. |

### Workspaces

| Command | Description |
|---|---|
| `jade new <name>` (or `jade workspace new <name>`) | Create `workspace/<name>/` with each chosen app on branch `<name>` (outside a hub, a workspace beside your clones; see [Without a hub](#-without-a-hub)). Choose apps with `-a/--all`, `--apps a,b`, or the interactive picker. Re-running it on an existing workspace adds the apps that are missing. A workspace created with only some of the apps records which ones (in `.jade-group.json`), so `status` and `doctor` don't report the rest as missing. `--from <branch>` starts new branches from that branch, tag or commit. For a branch, it uses whichever of the local branch and `origin/<branch>` is further ahead, so unpushed commits aren't dropped instead of the repo's HEAD. |
| `jade fork <name> [--apps a,b] [-a]` | Create a workspace from where you are and move your uncommitted work into it. Each app gets a new branch `<name>` at the commit its source is on; staged, unstaged and untracked changes move over (staged stays staged), and the source is left clean on its branch. Ignored files and nested repos stay put; `.env` is copied from the source. The source is the workspace you're in (from `main/` it asks which apps; any other workspace takes them all) or, outside a hub, the clone you're in. It refuses, changing nothing, if the name is taken or a merge or rebase is in progress. |
| `jade workspace add --repo <app>` | From inside a workspace, add an app that's already in the hub to it. `jade workspace add <name>` still creates a workspace, but it is deprecated and prints a warning on stderr: use `jade new <name>`. At 1.0, `workspace add <app>` will add a repo to the current workspace. |
| `jade review <ticket> [--pick app=branch] [--no-gh] [--dry-run]` | Fetch every app, then create `workspace/<ticket>/` with only the apps that have a branch (or, via `gh`, an open PR title) matching the ticket, each checked out on its real branch. Apps with several candidates are left out until you choose one with `--pick`. |
| `jade workspace list [--json]` | List every workspace and the branch each app is on. |
| `jade workspace update [workspace]` | Merge each app's latest default branch into a workspace (the current one by default, or `main`). |
| `jade list [--app <name> …] [--json]` | Repeat `--app` to limit results to specific repositories, e.g. `jade list --app jade --app artifacts --json`. Only matching apps contribute to dirty state, and targets without matches are omitted. By default, lists every place `jade switch` can go: the default checkout (`main/`, or your clone outside a hub), jade's workspaces and worktrees made by hand, with each app's branch and whether it's dirty. |
| `jade switch [target]` | Move the shell into `<name>`, `<name>/<app>`, `^` (the default checkout), `-` (the previous target) or an unmanaged `<app>@<branch>`. No target opens a picker. Without the shell wrapper it prints the path, so `cd "$(jade switch feat)"` works. |
| `jade shell install [--shell zsh\|bash\|fish]` | Add the shell wrapper to your rc file once, so `jade switch`, `jade new` and `jade fork` can change your shell's directory. `jade shell init <shell>` prints it. |
| `jade workspace remove <name> [-d] [-f]` | Remove a workspace's worktrees, then its directory if nothing else is left in it (other files keep it, and jade says which). It refuses, touching nothing, while any worktree has uncommitted changes; `-f` removes them anyway. `-d` also deletes branch `<name>` in the apps that have it, skipping unmerged ones unless you add `-f`, and reports any other refusal with git's reason. Unpublished apps' unmerged branches are never force-deleted. Outside a hub it only removes a directory with jade's marker, and branches stay in your clone unless `-d`. |

### Day-to-day

| Command | Description |
|---|---|
| `jade status [name] [--summary] [--json]` | Inside a workspace, show its apps and branches. Outside one, show the hub summary. Outside a hub, it names the stage and shows your clones, jade's workspaces and unmanaged worktrees (`--json` has `view: "standalone"` and no `hub` key). |
| `jade update [-v]` | Fast-forward every app in `main/` to the latest from origin. |
| `jade checkout <branch> [--app <app>] [-c]` | Check out a branch (or create one with `-c`) in an app. |
| `jade exec [-g workspace] [--apps a,b] [-p] [--shell] -- <cmd...>` | Run a command in every app of a workspace (the current one by default), with `JADE_APP`, `JADE_WORKSPACE` and `JADE_HUB` set (and their old names `JADE_GROUP` and `JADE_ROOT`). Keeps going past failures and exits non-zero if any app failed. `-p` runs all apps at once. The command runs directly, with no shell; for pipes, `&&` and the like pass `--shell` and one quoted string (`jade exec --shell -- "bun install && bun test"`). |
| `jade doctor [workspace] [--dry-run] [--add-missing] [--adopt] [--json]` | Fix what `jade status` flags: put detached apps, and apps in `main/` that drifted off their default branch, back on their branch, and copy missing `.env` files. Use `jade doctor <workspace> --adopt --dry-run` to preview recording the apps present in an older partial workspace as its intended subset. Omit `--dry-run` to record the subset and apply ordinary repairs. Existing metadata is preserved, readable or not, and `main/` is never adopted. With `--add-missing`, it also creates missing worktrees. It never checks out over uncommitted changes or takes a branch another worktree has checked out. Outside a workspace, it checks every workspace; inside a Git checkout jade didn't make, only `--dry-run` does, and repairs need a workspace name. |
| `jade env sync` | Copy `.env` files under `.env/<app>/` into every worktree of that app, preserving nested paths. |
| `jade open [workspace] [--tmux]` | Open a workspace as a herdr-tui workspace, Rex session or tmux session. See [below](#-herdr-tui-rex--tmux). |
| `jade skills install` | Install the bundled agent skills. See [below](#-agent-skills). |

> **Adding an app to a workspace:** run `jade add <app>` from inside the
> workspace (it also checks the app out there), or, for an app that's already in
> the hub, `jade workspace add --repo <app>` from inside it. Outside a workspace,
> `jade add` only checks the app out in `main/`; pull it into one with
> `jade new <workspace> --apps <app>`. A workspace made with only some apps
> (`--apps`, or a partial pick) doesn't expect apps you add to the hub later,
> unless you add them this way.

### Checking on a workspace

`jade status` adapts to where you run it. Inside a workspace, it lists each app and its
branch, and marks anything that doesn't match:

```console
$ cd ~/work/acme/main
$ jade status
workspace: main
  frontend  main  [behind 3]
  backend   hotfix-login  [drift]
```

`[behind 3]` means the app's branch lacks 3 commits that the app's default branch has on
`origin`. It's measured from the last fetch (`jade status` never touches the network), so
run `jade update` first for a current answer. `[origin?]` means the branch shares no
history with `origin/<default branch>`, which usually means `origin` points at a different
repository; `--json` shows the origin URL (credentials masked) and the exact comparison.

Only `main/` is checked for drift, against each app's default branch. In any other
workspace, an app's branch can differ from the workspace name: jade creates it with
that name, but switching or renaming it afterwards is fine.

Pass a name (`jade status feat-auth`) to report on a workspace from anywhere, or
`--summary` to force the hub summary (`--root` is its old name). `--json` returns the full report: working-tree
counts, `.env` gaps, missing worktrees, herdr-tui open state, and an `attention[]` list
that pairs each problem with the command that fixes it. `jade doctor` applies the
safe fixes for you.

A workspace made by `jade review` records each app's expected branch in
`workspace/<ticket>/.jade-group.json`. That way `status` and `doctor` don't count
its left-out apps as missing, and re-add any of them on its PR branch.

## 🖥️ herdr-tui, Rex & tmux

`jade open` lays a workspace out in your terminal multiplexer like this:

- 🏠 A **root tab or window** at the workspace's folder. Every app is a direct subdirectory there, so an agent like `claude` started in this tab can see all of them at once.
- 📁 **One tab or window per app**, opened in that app's directory, in `jade.json` order.
- ♻️ **No duplicates.** If the workspace is already open, `jade open` focuses or reuses it instead of creating it again.

```bash
cd workspace/feat-navigation
jade open              # open the current workspace
jade open feat-auth    # or name one (defaults to main when outside a workspace)
```

### herdr-tui

When jade runs inside a [herdr-tui](https://herdr.dev) session (`HERDR_ENV=1`), the
workspace becomes a **dedicated herdr-tui workspace** labeled with its name, and it
gets focus. jade drives herdr-tui through its `herdr` CLI and uses `HERDR_BIN_PATH` when it's set.

### Rex

When jade runs in a Rex terminal (`REX_BLOCK` set, and not inside herdr-tui or a
tmux client), the workspace becomes a **Rex session** labeled with its name: a root
window plus one window per app. If a session with that label already exists, jade
reuses it. jade then asks the Rex app showing your terminal to go to the session's
root window. That needs **Remote Control** turned on in Rex.app's Settings, under
General; without it the session is still created, and jade tells you to pick it from
Rex's session list. jade runs `rex` from `REX_BIN_PATH`, else `$REX_BIN_DIR/rex`
(which Rex sets in its terminals), else `rex` on your `PATH`.

### tmux

Outside herdr-tui and Rex, or when you pass `--tmux`, jade creates a **tmux session** named
after the workspace. How it hands control to you depends on where you run it:

| Where you run it | What happens |
|---|---|
| A plain terminal | The session is created (or found), then attached with `tmux attach-session`. |
| Inside a tmux client (`$TMUX` set) | jade runs a non-blocking `switch-client` to the session. |
| Inside a herdr-tui pane, with `--tmux` | The session is created and left running in the background, so tmux isn't nested inside herdr-tui. |

jade uses `TMUX_BIN_PATH` when it's set, and otherwise `tmux` on your `PATH`.

### herdr-tui plugin

[`packages/herdr-tui`](packages/herdr-tui) is a [herdr-tui plugin](https://herdr.dev/docs/plugins/)
that puts jade into herdr-tui's UI:

| Entry point | Kind | What it does |
|---|---|---|
| **Jade: Open workspace** | action | Runs `jade open` for the focused pane's workspace. |
| **Jade: Sync env files** | action | Runs `jade env sync`. |
| **Jade board** | overlay pane | Lists every workspace with its per-app branches. Pick one to open it, or create a new feature workspace. |
| **Jade: Switch workspace** | overlay pane | A fast switcher. Workspaces that are already open float to the top and get focused instantly. Picking a closed one runs `jade open`. |

```bash
herdr plugin link /path/to/jade/packages/herdr-tui   # local development
herdr plugin install <org>/jade/packages/herdr-tui   # once published
```

To bind the switcher to a key, add this to `~/.config/herdr/config.toml`, then run
`herdr server reload-config`:

```toml
[[keys.command]]
key = "prefix+shift+s"
type = "shell"
command = 'herdr plugin pane open --plugin josephgroves.jade --entrypoint switcher --placement overlay --focus --env JADE_CWD="$HERDR_ACTIVE_PANE_CWD"'
description = "Jade: switch workspace"
```

The `JADE_CWD` part passes along the focused pane's directory, so the switcher
finds the right hub no matter what the plugin's own working directory is.

Each plugin script is a thin wrapper around the `jade` binary on your `PATH`
(override it with `JADE_BIN_PATH`), so none of jade's logic is duplicated in the
plugin. The panes get their data from `jade status --json --root` and
`jade workspace list --json`.

See its [README](packages/herdr-tui/README.md).

### herdr-app mod

[`packages/herdr-app`](packages/herdr-app) is a mod for [herdr-app](https://herdr.dev),
the desktop app. It shows `main` and every workspace as a card: each one lists
only the apps it has a worktree of, with their branches, changes and drift, plus
the agents working in it. From a card you can open the workspace as a space (a root
tab plus a tab per app), run `jade doctor` on it, or create a new workspace. Install
it with `packages/herdr-app/install.sh`, then show it as a side panel in your
layout, a tab, or a popup (`herdr-app do mod.open '{"name":"jade"}'`).
See its [README](packages/herdr-app/README.md).

## 🤖 Agent skills

jade ships skills that help coding agents work with a jade hub:

| Skill | Teaches the agent |
|---|---|
| `jade-workspace` | The layout, hub discovery, and the core commands. |
| `jade-review` | How to review a ticket across repos with `jade review`: reading its report, resolving ambiguous apps, and cleaning up. |

```bash
jade skills install                        # auto-detect .claude/ and/or .cursor/ in the cwd
jade skills install --target claude        # force a target: cursor | claude | all
jade skills install --scope user           # install to ~/.claude/skills, ~/.cursor/skills
jade skills install --project ../other-repo
```

Agents that speak MCP can also use the [MCP server](packages/mcp/README.md), which
reads a hub's context, workspaces and health, and can create workspaces.

The skill text is imported at build time, so a binary built with `bun build --compile`
contains the skills and doesn't need a `skills/` folder next to it.

## 🧑‍💻 Development

This repo is a Bun workspace with four packages:

| Package | Version | Description |
|---|---|---|
| [`packages/cli`](packages/cli) | 0.6.0 | The `jade` CLI (citty + @clack/prompts). This README is its documentation. |
| [`packages/herdr-tui`](packages/herdr-tui) | 0.2.1 | The herdr-tui plugin. See its [README](packages/herdr-tui/README.md). |
| [`packages/herdr-app`](packages/herdr-app) | 0.4.0 | The herdr-app mod. See its [README](packages/herdr-app/README.md). |
| [`packages/mcp`](packages/mcp) | — | The MCP server. See its [README](packages/mcp/README.md). |

```bash
bun test                # run the test suite
bun run typecheck       # type-check every package
bun run jade status     # run the CLI from source
bun run build           # compile packages/cli/jade (a bytecode build, for startup time)
bun run bench           # time a cold start of the CLI, from source and compiled
```

Commands run on [Effect](https://effect.website) v4 (`packages/cli/src/runtime/`), which
handles cancellation, typed failures and optional telemetry: `JADE_LOG_LEVEL=debug` logs
JSON to stderr, and `JADE_OTLP_ENDPOINT` exports traces and metrics
([what they contain](docs/observability.md)). Each command is loaded
only when it's used, so register new ones in `packages/cli/commands.ts`. The reasoning is in
[`docs/decisions/`](docs/decisions).

Commands are written as `make*Command(...)` factories that take injectable
`GitBackend`, `FileSystemBackend`, and `ConfigBackend` implementations. Tests pass in
the mocks from `packages/cli/src/test/` instead of starting real git processes.

To check that compiled binaries embed the skill text and the logo, run
`bun run --cwd packages/cli test:embed`. It's left out of the default `bun test`
because some environments block creating `.cursor` in spawned processes.

See [CHANGELOG.md](CHANGELOG.md) for release history.
