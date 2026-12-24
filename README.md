<div align="center">

<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/jade-color-dark.svg">
    <img src="docs/brand/jade-color.svg" alt="jade" width="342">
  </picture>
</h1>

</div>

Jade gives each task its own folder, with every repository you need checked out on the same branch. You can start a second task while the first one is still in progress, and your existing checkouts stay as they are.

## Getting started

You need [Git](https://git-scm.com) 2.31 or newer, [Bun](https://bun.sh) (tested with 1.4.5) and a Unix shell.

### Install

```bash
git clone https://github.com/grovesjosephn/jade.git
cd jade
bun install
bun run install-global
```

This builds `jade` and puts it in `~/.local/bin`, replacing any `jade` already there. Check it with `jade --version`. If your shell can't find the command, add `~/.local/bin` to your `PATH`.

### Try it on your own repositories

This example assumes you already have two clones, `~/code/frontend` and `~/code/backend`. Change the names to match yours.

```bash
cd ~/code
jade new jade-trial --apps frontend,backend
cd jade-trial
jade status
```

You now have `~/code/jade-trial/frontend` and `~/code/jade-trial/backend`, each on a new `jade-trial` branch created from that repository's default branch. Uncommitted work stays in your original clones. If a clone has a `.env` file at its root, Jade copies it too. Use a different name if you already have a `jade-trial` branch or folder.

Have only one repository? Run `jade new jade-trial` inside it, then `cd ../jade-trial`.

When you've finished looking around, remove the trial.

```bash
cd ..
jade workspace remove jade-trial -d
```

The `-d` flag also deletes the `jade-trial` branches if they have no unmerged work. Jade refuses to remove a workspace with uncommitted or untracked files, including a `.env` that Git doesn't ignore. **Ignored files inside the workspace are deleted with it**, so save anything you want to keep first.

---

[How it works](#how-it-works) ·
[Without a hub](#without-a-hub) ·
[Hubs](#set-up-a-hub) ·
[Commands](#commands) ·
[Terminals](#terminal-integration) ·
[Agents](#agent-skills-and-mcp) ·
[Upgrading](#upgrading-and-uninstalling) ·
[Development](#development)

## How it works

Jade is built on [Git worktrees](https://git-scm.com/docs/git-worktree), which let one repository have several checkouts that share their history. Jade calls a folder of related checkouts a **workspace**.

You can create workspaces next to ordinary clones, as in the example above. If you work across many repositories, you can also collect them in a **hub**. A hub keeps one bare clone of each repository (Jade calls each one an **app**) and puts all your workspaces in one place.

```
acme/                       # the hub
├── .bare/                  # one bare clone per app, holding the Git data
│   ├── frontend/
│   └── backend/
├── main/                   # each app on its default branch
│   ├── frontend/
│   └── backend/
├── workspace/              # every other workspace
│   └── feat-navigation/
│       ├── frontend/       # on branch feat-navigation
│       └── backend/        # on branch feat-navigation
├── .env/                   # optional env templates for each app
│   ├── frontend/.env
│   └── backend/.env
└── jade.json               # hub config
```

The [glossary](GLOSSARY.md) defines these terms in full.

## Without a hub

Jade works in an ordinary clone or a folder of clones. It works out your situation from the current directory, and `jade status` names it as **solo** (one clone), **parallel** (one clone with workspaces), **multi** (workspaces across several clones) or **folder** (a directory of clones).

```bash
cd ~/code/api
jade new login        # creates ~/code/login/api on a new branch from the default branch
jade fork spike       # creates ~/code/spike/api and moves your uncommitted work into it
jade list             # shows the clone, Jade's workspaces and your own worktrees
jade switch login     # goes there (needs 'jade shell install')
jade switch ^         # goes back to the clone
jade workspace remove login
```

Workspaces sit beside their clones, at `<parent>/<name>/<repo>/`, and each has a `.jade-group.json` file that marks it as Jade's. Jade never switches the branch in your original clone. Only `jade fork` changes its files, by moving uncommitted work out.

In a folder of clones, `jade new` asks which repositories to use. You can also pass `--apps a,b`, or `-a` for all of them. Worktrees you made yourself with `git worktree add` are listed as *unmanaged*. You can switch to them, and Jade leaves them alone.

Inside a Jade workspace, `jade add web` adds the clone at `~/code/web` on the workspace's branch. `jade add <url>` first clones the repository beside the others. Some commands, such as `open`, `exec`, `doctor`, `update`, `env sync` and `review`, need a hub for now. The [design notes](docs/design/journey.md) explain how these stages fit together.

## Set up a hub

Create a hub, point it at your GitHub organization and add repositories by name or full URL.

```bash
jade init ~/work/acme --orgUrl https://github.com/acme
cd ~/work/acme

jade add frontend
jade add backend
jade add git@github.com:other-org/shared-lib.git --name shared

jade new feat-navigation --all
cd workspace/feat-navigation
```

Commit and push in each app as you normally would. These commands help you keep track of the whole workspace.

```bash
jade status              # branches and problems
jade workspace update    # merge the latest default branches into this workspace
```

After your work is merged, go back to the hub and remove the workspace.

```bash
cd ~/work/acme
jade workspace remove feat-navigation -d
```

If you already have a clone, [`jade import`](#setup) can move its branches and uncommitted work into a hub and leaves the original folder in place.

Commands find the hub by looking upward from the current directory for `.bare/`. Pass `--hub <path>` to choose one yourself.

### Hub configuration

`jade init` creates `jade.json`, and `jade add` and `jade remove` keep it up to date.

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
| `orgUrl` | Lets you run `jade add <repo-name>` without a full URL, and is where `jade publish` creates repositories. Accepts an `https://` or `ssh://` URL, the `git@host:org` form, a GitHub owner name such as `acme`, or `host/owner` such as `gitlab.com/acme`. |
| `apps` | The apps in the hub, in the order you added them. `jade open` uses this order for tabs. |
| `defaultBranch` | An optional override for one app, set by `jade add --branch`. Without it, Jade detects the branch from the remote. |

### Environment files

Put `.env` files under `.env/<app>/` in the hub. `jade new` and `jade add` copy them into new checkouts, and `jade env sync` copies them into every checkout of that app. Paths are preserved, so `.env/monorepo/packages/api/.env` ends up at `packages/api/.env` inside each `monorepo` checkout. **Syncing overwrites matching `.env` files.** Other files are left alone.

### Branches and checkouts

Git can't check out one branch in two worktrees, and it can't hold both `test` and `test/x`. In either case, Jade creates a branch with a unique suffix, such as `feat-x-a1b2c3d`, and tells you. You can switch or rename branches freely in any workspace except `main`, which is expected to stay on each app's default branch.

A clone or worktree that you placed inside `workspace/` yourself isn't treated as a workspace. Jade won't put anything inside it, and commands run from there ask you to name a workspace. `jade list` shows an app's hand-made worktrees as *unmanaged*, and `jade switch <app>@<branch>` takes you to one.

## Commands

Run `jade <command> --help` for every option. Commands that work in a hub accept `--hub <path>`.

### Setup

| Command | What it does |
|---|---|
| `jade init <path> [--orgUrl <url>]` | Creates a hub. |
| `jade add <name\|url> [--name <app>] [-b <branch>]` | Clones a repository into the hub, checks it out in `main/` and records it in `jade.json`. Run it inside a workspace to add the app there too. An app already in the hub is only added to the workspace. |
| `jade add --new <name> [-b <branch>] [--remote [--public]]` | The same as `jade create`. |
| `jade import <path> [--name <app>] [-b <branch>] [-g <workspace>]` | Copies an existing clone's branches, tags and origin into the hub. The default branch goes in `main/`. The branch you were on, with its uncommitted changes and `.env`, goes in a workspace named after it unless you pass `-g`. Uncommitted work on the default branch needs `-g` and goes on a new branch. The original folder stays. |
| `jade import <path> --check` | Lists what you would lose by deleting an imported clone, and exits with 1 if there is anything. `--remove-source` deletes the clone only when nothing would be lost. `--json` gives output for scripts. |
| `jade create <name> [-b <branch>] [--groups a,b\|all\|none] [--remote [--public]]` | Starts a new local repository with one empty commit and adds it to the hub. It also joins the current workspace, or the ones named by `--groups`. A remote is created only with `--remote`. You need a Git `user.name` and `user.email`. |
| `jade publish <app> [--url <url>] [--public] [--all-branches]` | Gives a local app a remote and pushes its default branch. By default it uses [`gh`](https://cli.github.com) to create a private repository under `orgUrl`. Use `--url` for an existing empty repository on any host. |
| `jade remove <app> [-f]` | Removes an app and all its checkouts from the hub. It refuses if work could be lost, such as unpublished commits, uncommitted changes or hand-made worktrees. `-f` removes it anyway. See the [change planned for 1.0](#changes-planned-for-10). |

### Workspaces

| Command | What it does |
|---|---|
| `jade new <name>` | Creates a workspace with each chosen app on branch `<name>`. Choose apps with `-a`, `--apps a,b` or the picker. Run it again to add missing apps. `jade workspace new` is the same command. |
| `jade new <name> --from <ref>` | Starts new branches from another branch, tag or commit. For a branch, Jade uses your local copy if it has commits that `origin` lacks, and the `origin` copy otherwise. |
| `jade fork <name> [--apps a,b] [-a]` | Creates a workspace from your current commits and moves uncommitted changes into it. Staged changes stay staged, and the source keeps its branch. Ignored files and nested repositories stay behind, and `.env` is copied. It refuses if the name is taken or a merge or rebase is in progress. |
| `jade add <app>` | Run inside a workspace to add an app to it. `jade workspace add --repo <app>` does the same for an app already in the hub. |
| `jade review <ticket> [--pick app=branch] [--no-gh] [--dry-run]` | Creates a workspace with only the apps that have a matching branch or, using `gh`, a matching open PR title. Each app uses its real branch. When an app has several matches, choose one with `--pick`. |
| `jade workspace list [--json]` | Lists every workspace and each app's branch. |
| `jade workspace update [workspace]` | Merges each app's latest default branch into the current or named workspace. |
| `jade list [--app <name>] [--json]` | Lists every place `jade switch` can go, with branches and uncommitted changes. Repeat `--app` to show several repositories. |
| `jade switch [target]` | Goes to `<name>`, `<name>/<app>`, `^` (the default checkout), `-` (the previous place) or `<app>@<branch>`. Without a target, it opens a picker. |
| `jade shell install [--shell zsh\|bash\|fish]` | Lets `switch`, `new` and `fork` change your shell's directory. Without it, `cd "$(jade switch feat)"` works. |
| `jade workspace remove <name> [-d] [-f]` | Removes a workspace. It refuses if there are uncommitted changes, and `-f` discards them. `-d` also deletes the matching branches. Unmerged branches are kept unless you add `-f`. In a hub, `-f` still keeps unmerged branches of apps that have no remote. Other files left in the workspace folder keep the folder in place. |

A workspace made with only some apps records that choice, so `status` and `doctor` don't report the others as missing.

### Daily work

| Command | What it does |
|---|---|
| `jade status [name] [--summary] [--json]` | Shows the current or named workspace, or a summary of the hub. |
| `jade update [-v]` | Fast-forwards every app in `main/` from origin. |
| `jade checkout <branch> [--app <app>] [-c]` | Checks out a branch, or creates it with `-c`. |
| `jade exec [-g workspace] [--apps a,b] [-p] [--shell] -- <cmd...>` | Runs a command in every app of a workspace and reports any failures. `-p` runs them in parallel. For pipes or `&&`, use `--shell` with one quoted string. `JADE_APP`, `JADE_WORKSPACE` and `JADE_HUB` are set. |
| `jade doctor [workspace] [--dry-run] [--add-missing] [--adopt] [--json]` | Repairs problems that `status` finds. See below. |
| `jade env sync` | Copies the hub's `.env` files into every checkout. |
| `jade open [workspace] [--tmux]` | Opens a workspace in your [terminal](#terminal-integration). |
| `jade skills install` | Installs the [agent skills](#agent-skills-and-mcp). |

### Check and repair a workspace

`jade status` lists each app and marks anything unexpected.

```console
$ cd ~/work/acme/main
$ jade status
workspace: main
  frontend  main  [behind 3]
  backend   hotfix-login  [drift]
```

`[behind 3]` means the branch is missing three commits from the default branch on origin, as of your last fetch. `jade status` never uses the network, so run `jade update` first for current results. `[drift]` marks an app in `main/` that left its default branch. `[origin?]` usually means `origin` points to the wrong repository, and `--json` shows the details.

`jade doctor` restores detached apps and drifted apps in `main/`, and copies missing `.env` files. It leaves an app alone, and tells you what to do, if a checkout would abandon uncommitted changes, commits on no branch, or an unfinished rebase or merge. `.env` files you already have keep their contents. Preview its work with `--dry-run`. Add `--add-missing` to create missing checkouts. For an older workspace that was meant to hold only some apps, `--adopt` records them.

### Output in scripts

When output isn't going to a terminal, Jade prints plain tagged lines, and commands that would prompt stop with a hint. Set `JADE_PLAIN=1` to force plain output or `JADE_PLAIN=0` to force terminal formatting. Commands with `--json` print only JSON to standard output.

## Terminal integration

`jade open` creates a root tab at the workspace folder, plus one tab for each app. An agent started in the root tab can see all the apps. If the workspace is already open, Jade reuses it.

Jade picks the terminal for you.

- **[herdr-tui](https://herdr.dev).** Inside a herdr-tui session, the workspace opens as a herdr-tui workspace.
- **Rex.** In a Rex terminal, it opens as a Rex session. To have Rex switch to it automatically, turn on **Remote Control** in Rex.app under Settings, General.
- **tmux.** Elsewhere, or with `--tmux`, it opens as a tmux session. Inside tmux, Jade switches to that session. Inside herdr-tui with `--tmux`, the session starts in the background.

Set `HERDR_BIN_PATH`, `REX_BIN_PATH` or `TMUX_BIN_PATH` if Jade needs help finding one of these programs.

### herdr-tui plugin

The [herdr-tui plugin](packages/herdr-tui/README.md) adds a workspace board, a quick switcher and actions to open workspaces or sync env files. From your Jade clone, run

```bash
herdr plugin link "$PWD/packages/herdr-tui"
```

The plugin README shows how to bind the switcher to a key.

### herdr-app mod

The [herdr-app mod](packages/herdr-app/README.md) shows each workspace as a card with its branches, changes and agents. You can create, open and repair workspaces from it.

```bash
packages/herdr-app/install.sh
herdr-app do mod.open '{"name":"jade"}'
```

## Agent skills and MCP

Jade includes two skills for coding agents. `jade-workspace` explains the layout and main commands, and `jade-review` covers reviewing a ticket across repositories.

```bash
jade skills install                        # detects .claude/ or .cursor/ here
jade skills install --target claude        # cursor, claude or all
jade skills install --scope user           # install for your user account
jade skills install --project ../other-repo
```

Agents that support MCP can use the [Jade MCP server](packages/mcp/README.md) to inspect projects and create workspaces.

## Upgrading and uninstalling

Read the [changelog](CHANGELOG.md) before upgrading. Then update your Jade clone and rebuild.

```bash
git pull
bun install
bun run install-global
```

If you use the agent skills or herdr-app mod, run `jade skills install` or `packages/herdr-app/install.sh` again to update them.

To remove the installed program, run `bun run uninstall` from the Jade clone. Your repositories and workspaces stay where they are.

### Changes planned for 1.0

- `jade remove <app>` run inside a workspace will remove the app from that workspace only. Removing it from the hub will require `--hub` or running at the hub root. Today it still removes the app from the whole hub and prints a notice.
- `jade workspace add <app>` will add an app to the current workspace. Today, `jade workspace add <name>` still creates a workspace with a deprecation warning. Use `jade new <name>`.

If you have scripts from before 0.4, replace `-w, --workspace <path>` with `--hub <path>` and `status --root` with `status --summary`. Workspaces were previously called groups, which is why some flags, files and environment variables still use that name.

## Development

This repository is a Bun workspace with four packages.

| Package | Version | What it is |
|---|---|---|
| [`packages/cli`](packages/cli) | 0.6.0 | The `jade` CLI. This README is its documentation. |
| [`packages/herdr-tui`](packages/herdr-tui) | 0.2.1 | The [herdr-tui plugin](packages/herdr-tui/README.md). |
| [`packages/herdr-app`](packages/herdr-app) | 0.4.0 | The [herdr-app mod](packages/herdr-app/README.md). |
| [`packages/mcp`](packages/mcp) | n/a | The [MCP server](packages/mcp/README.md). |

```bash
bun install
bun test                             # run tests
bun run typecheck                    # type-check every package
bun packages/cli/index.ts --help     # run the CLI from source
bun run build                        # build packages/cli/jade
bun run bench                        # measure startup time
```

To use your source checkout as the `jade` command, run `bun link` inside `packages/cli`.

Run `bun run verify` to check the Blood models and replay workspace creation, removal, fork, main update, workspace update and doctor scenarios. See [workspace verification](verification/README.md) for setup.

The CLI uses citty, `@clack/prompts` and [Effect](https://effect.website) v4. Register new commands in `packages/cli/commands.ts`. Command factories accept Git, filesystem and config backends, so tests can use the mocks in `packages/cli/src/test/`. The [decision records](docs/decisions) explain the runtime and startup design.

Set `JADE_LOG_LEVEL=debug` for JSON logs on standard error, or `JADE_OTLP_ENDPOINT` to export traces and metrics. [Logs, traces and metrics](docs/observability.md) lists what they contain.

To check that compiled builds include the skills and logo, run `bun run --cwd packages/cli test:embed`. It is separate from `bun test` because some environments block creating `.cursor` in spawned processes.

---

<div align="center">

![Bun](https://img.shields.io/badge/runtime-bun-f9f1e1?logo=bun&logoColor=black)
![TypeScript](https://img.shields.io/badge/lang-typescript-3178c6?logo=typescript&logoColor=white)
![Git](https://img.shields.io/badge/git-%E2%89%A52.31-f05032?logo=git&logoColor=white)
![Version](https://img.shields.io/badge/version-0.6.0-2e8b57)

[Release history](CHANGELOG.md)

</div>
