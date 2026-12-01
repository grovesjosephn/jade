# The jade journey

jade grows with the person using it. It starts as a way to make workspaces next to an ordinary clone, and it
ends, for people who work across many repos, at the hub. It's built on git worktrees throughout, but nobody
has to know about worktrees or bare repos to use it.

## Stages

Most developers move through four situations:

1. **One repo, one line of work.**
2. **One repo, many lines of work.** Parallel work (yours, and your agents') overlaps, and juggling branches in
   one checkout gets awkward. Each line of work gets its own workspace.
3. **Work that spans repos.** A change touches several repos, so a workspace holds one worktree per repo.
4. **The hub.** Many repos, managed together.

Every stage is a place you can stay. jade isn't a funnel into the hub.

jade works out the stage from the directories and repos around the current directory; it never asks.
`jade status` names the stage it found.

| Stage | On disk | What jade adds |
| --- | --- | --- |
| **solo** | One ordinary clone. | Nothing yet. |
| **parallel** | One clone, plus jade workspaces made from it. | A workspace per line of work. |
| **multi** | Several clones, with workspaces that span more than one. | Feature workspaces across repos. |
| **folder** | Not in a repo, but the directory's children are clones. | Workspaces across the clones in view. |
| **hub** | `.bare/`, `jade.json`, `main/`, `workspace/`. | A registry, an untouched `main/`, a `.env` store, one root for everything. |

### How the stage is found

From the current directory, the first rule that matches wins:

1. **A hub above the current directory** (`.bare/` in an ancestor): hub. A hub always behaves the same.
2. **Inside a jade workspace** (a directory above carries jade's marker): parallel, or multi when this
   workspace and its siblings use more than one clone.
3. **Inside a clone**, or a worktree of one: parallel or multi when jade workspaces exist for it, solo when
   none do.
4. **Not in a repo, but the direct children are clones**: folder. Bare repos, submodules, linked worktrees
   and jade's own workspace folders don't count.
5. **Otherwise**: none.

Finding the stage only reads; it never moves or writes anything. In directories jade didn't create, git runs
with hooks and fsmonitor turned off.

## Before the hub

### The home clone

Before the hub, each repo's git data lives in your own clone, and jade's worktrees hang off it. That clone is
the repo's **home**. (In a hub, the home is `.bare/<app>`.) jade never switches the home clone's branch or
touches its files: it's your checkout.

### Where workspaces go

A workspace sits beside the clones it uses, at `<parent>/<name>/<repo>/`:

```text
~/code/
├── api/                 your clone (the home)
├── web/                 your clone (the home)
├── login/               a jade workspace
│   ├── api/             worktree of ~/code/api, branch login
│   └── web/             worktree of ~/code/web, branch login
└── billing/
    └── api/
```

There's a `<repo>/` level even for a single repo, so a workspace has the same shape at every stage and the
same shape as a hub's `workspace/<name>/<app>/`.

A name that's already a directory is refused unless that directory is one of jade's workspaces.

### The marker

Each workspace carries `.jade-group.json` with `kind: "standalone"`, the workspace's name, and each repo's
branch. Which clone owns each worktree isn't stored: jade reads it from git, so moving a clone doesn't leave
a stale path behind. Worktrees made by hand with `git worktree add` have no marker. jade lists them as
**unmanaged** and can switch to them, but never changes or removes them.

## The verbs

| Command | What it does |
| --- | --- |
| `jade new <name>` | A workspace from the default branch. |
| `jade fork <name>` | A workspace from where you are, carrying your uncommitted work. |
| `jade list` | Every worktree in view. |
| `jade switch [target]` | Moves the shell into a workspace. |
| `jade status` | The stage, and the workspaces and their apps. |
| `jade workspace remove <name>` | Removes a workspace safely. |
| `jade add <repo>` | Brings a repo into the current workspace. In a hub it also registers the repo if it's new. |

These work at every stage.

### `jade new <name>`

Each repo gets a new branch `<name>` from its default branch: `origin/HEAD`, else `main`, else `master`, or
`--from <ref>`. Uncommitted work in the clone stays where it is.

Which repos:

- **In a clone:** that clone. (At the multi stage, you pick, as in a folder.)
- **Inside a jade workspace:** that workspace's repos.
- **In a folder of clones:** you pick, or name them with `--apps a,b`, or take every one with `-a`. Never
  every repo by default.

A branch that's checked out somewhere else (say, in the clone itself) is refused rather than renamed. The
clone's root `.env` is copied into each new worktree that has none.

### `jade fork <name>`

Like `new`, but from the current branches, and the uncommitted work comes along:

- Each app gets a new branch `<name>` at the commit its source is on. A detached HEAD works too.
- Staged, unstaged and untracked changes move into the fork, and staged changes stay staged. The source ends
  clean, on the branch it was on.
- Ignored files and nested repos stay in the source. `.env` is copied from the source worktree.

The source is where you are: the apps of the workspace you're in (in a hub, `main/` asks which apps; any
other workspace takes them all), or the clone you're in. `--apps` narrows the selection.

The work travels as a stash entry, which works because both worktrees share one repo and start on the same
commit. Until the move finishes, the entry in `git stash list` is the way back.

Before changing anything, `fork` refuses a name that already exists as a directory or a branch, and a source
in the middle of a merge, rebase, cherry-pick, revert or bisect. If a worktree can't be made, the ones
already made are removed again. Work that won't apply in the fork goes back to the source. If it can't go
back either, it stays in the stash list, and jade prints the command to restore it.

### `jade add <repo>`

Inside a jade workspace, `jade add` brings another repo into it. That's how a workspace grows from one repo
to several. The repo's clone sits beside the workspace's other clones, and it can be named three ways:

- **By name:** `jade add web` uses `<parent>/web`, which must already be a clone.
- **By path:** `jade add ../web` is the same clone, spelled as a path.
- **By URL:** `jade add <url>` clones it to `<parent>/<name>` first. `--name` picks the folder name.

The repo gets a worktree at `<workspace>/<repo>/` on the workspace's branch: a new branch from its default
branch, or the existing branch of that name. The marker gains the repo, and the clone's `.env` is copied in.
The clone itself isn't switched or touched. A clone made from a URL stays even if the worktree then fails.

Outside a workspace, `jade add` says to make one first with `jade new`. `jade workspace add --repo <name>`
does the same as `jade add <name>`, for a clone that's already there.

### `jade list` and `jade switch`

`jade list` shows every worktree in view: the default checkout (the home clone, or `main/` in a hub), jade's
workspaces, and unmanaged worktrees, each with its branch and dirty state. `--json` is for scripts.

`jade switch` targets:

| Target | Goes to |
| --- | --- |
| `<name>` | A workspace's folder. |
| `<name>/<app>` | One app in a workspace. |
| `^` | The default checkout. `^/<app>` for one repo. |
| `-` | The previous target. |
| `<app>@<branch>` | An unmanaged worktree. |
| (nothing) | A picker. |

A program can't change its parent shell's directory. `jade shell install` adds a small wrapper to your shell
startup file so `switch`, `new` and `fork` can `cd` for you. Without it, they print the path, so
`cd "$(jade switch login)"` works.

### Removing a workspace

`jade workspace remove <name>`:

- refuses a directory without jade's marker
- removes each worktree with `git worktree remove`, never forcing it
- stops at a worktree with uncommitted changes, unless `--force`
- deletes the folder only when nothing is left in it
- keeps the branches, unless `--delete-branches`

The same rules apply in a hub.

## The hub

The move to a hub is the one step that relocates anything, so it always goes through `jade init` and is
always confirmed. jade never creates a hub on its own.

What the hub gives that the earlier stages don't:

- **An untouched `main/`.** jade owns it and keeps it current. Before the hub, the default-branch checkout is
  your own clone, which jade has to leave alone.
- **A registry** (`jade.json`). Apps are added by short name and listed in a stable order, and an app is
  known even with no checkout anywhere.
- **A `.env` store** (`.env/<app>/`) that belongs to no checkout.
- **One root for everything.** Hub-wide `status --summary`, the herdr-app panel, `open` from anywhere, and
  `review` across every app.

Moving from earlier stages to the hub is planned as an in-place conversion: the clone's `.git` becomes
`.bare/<app>`, and existing workspaces move under `workspace/`. Nothing is re-cloned, so stashes, hooks,
config and local branches come along.

## Changing verbs

Some existing spellings change meaning. Each change comes in two steps: a warning now, and the switch at 1.0.

| Today | Now | At 1.0 |
| --- | --- | --- |
| `jade workspace add <name>` creates a workspace | Still does, with a warning; use `jade new <name>` | Adds a repo to the current workspace (`jade workspace add --repo <app>` already does) |
| `jade remove <app>` removes the app from the hub | Still does, with a warning | Takes the app out of the current workspace; removing it from the hub needs the hub root or `--hub` |
| `jade create <name>` | Still works; same as `jade add --new <name>` | Unchanged |

## Not built yet

- Converting a clone into a hub with `jade init`.
- A hook that runs after a workspace is created.
- `open`, `exec`, `doctor`, `update`, `env sync`, `checkout`, `review`, `workspace list` and
  `workspace update` before a hub.
- `jade import` folding into `jade add <path>`.
