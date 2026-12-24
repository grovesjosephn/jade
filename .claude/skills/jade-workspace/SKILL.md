---
name: jade-workspace
description: >-
  Documents the Jade CLI multi-repo workspace layout (bare repos under .bare/,
  main and named workspaces), discovery by walking up to .bare/, workspaces
  beside a plain clone or a folder of clones before any hub, and commands for
  init, new, add, list, switch, contextual status, and workspace new/list/remove.
  Use when working in a Jade-managed tree, automating Jade, or when the user
  mentions jade, multi-app workspaces, git worktrees, or .bare/.
---

# Jade workspace

## Mental model

A **hub** is the folder that holds everything jade manages. Jade keeps **one bare clone per app** under `.bare/<app>/`. Each **workspace** is a directory of **git worktrees** (one per app) so every app can sit on the same branch name for a feature. The **`main`** workspace tracks default branches; other workspaces live under **`workspace/<name>/`** and usually use branch `<name>` across apps.

## Directory layout (ground truth)

Paths are relative to the **hub** (the directory that contains `.bare/` and `jade.json`).

```
<hub>/
  jade.json              # config: apps[], optional orgUrl
  .bare/
    <app>/               # bare clone (single source of truth for git objects)
  main/
    <app>/               # worktree on default branch (for main)
  workspace/
    <name>/              # named workspace (feature workspace)
      <app>/             # worktree; branch typically matches <name>
```

**Every non-`main` workspace is under `workspace/<name>/`** (`getWorkspacePath` in `packages/cli/src/core/layout.ts`).

## Discovery

Commands find the hub by **walking up from cwd** until a `.bare/` directory exists (`findHub`). Pass **`--hub <path>`** to use an explicit hub when cwd is outside the tree. `-w`/`--workspace` is the deprecated old name for `--hub`: it still works but warns, so don't use it.

With no hub above cwd (and no `--hub`), `new`, `fork`, `add`, `list`, `switch`, `status` and `workspace remove` work on the clone, or folder of clones, around cwd instead. See "Before a hub" below. The other commands (`import`, `create`, `publish`, `exec`, `doctor`, `review`, `open`, …) need a hub.

## Command cheat sheet

| Command | Purpose |
|--------|---------|
| `jade init <path> [--orgUrl <url>]` | Create `.bare/`, `main/`, `workspace/`, and `jade.json`. |
| `jade add <repo-or-url> [--name <app>] [-b branch] [--hub path]` | Bare-clone app into `.bare/<app>`, then add a worktree in **`main/<app>`** (default branch), and register it in `jade.json`. **Run from inside a feature workspace** (`workspace/<name>/…`), it also adds the app's worktree there, on the branch that workspace expects, and copies its `.env`; run from `main/` or the hub root, other workspaces are not touched (backfill with `jade new <workspace> --apps <app>`). An app that's already in the hub, added from inside a workspace, just gets its worktree there. |
| `jade add --new <name> [-b branch] [--remote] [--public]` | The same as `jade create <name>`: a new local-only repo as an app. |
| `jade import <path> [--name <app>] [-b branch] [-g workspace]` | Bring an **existing local clone** into jade: `.bare/<app>` gets its branches, tags and `origin/*` refs (origin URL kept; no origin means local-only, like `jade create`), `main/<app>` sits on the default branch, and the checked-out branch plus **all uncommitted work** (staged, unstaged, untracked; `.env` too) goes to `workspace/<workspace>/<app>`. Workspace defaults to the branch name (`/` becomes `-`, recorded in `.jade-group.json`). Dirty work on the default branch or a detached HEAD needs `-g <name>` and goes on a new branch `<name>`. Every remote is kept with its URLs and refs. The source is never modified; the import ends by listing anything only the source has. |
| `jade import <path> [--name <app>] --check` | Don't import: compare a source with its existing import. Lists **blockers** (refs, stashes, uncommitted files, nested repos, submodule work or linked worktrees the import lacks) and **notes** (ignored files with sizes, hooks, per-repo git config, remotes that differ). Exits 1 on any blocker. `--name` is needed when the folder name isn't the app name. |
| `jade import <path> [--name <app>] --remove-source` | Rerun the check and delete the source only if there are no blockers. Notes don't block, so read them first. |
| `jade import … --json` | Any import mode as one JSON object: `mode`, paths (`source`, `bare`, `main`, `workspace`), `carried`, `remotes`, `published`, `safeToRemove`, `blockers`, `notes`, the raw `check`, `removed`, and `next` (commands to run next). Errors go to stderr as `{"error":{"message":...}}`. |
| `jade create <name> [-b branch] [--groups a,b\|all\|none] [--remote]` | Start a **new** repo locally: `.bare/<name>`, `main/<name>` with an empty first commit, and a jade.json entry. Also added to the current feature workspace (or `--groups`). No remote until `jade publish`. |
| `jade publish <app> [--url <url>] [--public] [--all-branches]` | Create the remote for a local-only app (`gh repo create` under `orgUrl`, or an existing empty repo via `--url`), push the default branch, and set up tracking. |
| `jade status [<workspace>] [--summary] [--json] [--hub path]` | **Contextual — output shape depends on cwd.** See "Reading `jade status`" below. |
| `jade skills install [--project <dir>] [--target cursor\|claude\|all] [--scope project\|user]` | Copy bundled skills into `.cursor/skills/` and/or `.claude/skills/`, project-local or under the home directory. |
| `jade new <name> [-a] [--apps app1,app2] [--from <branch>] [--hub path]` (also `jade workspace new`) | In a hub: create `workspace/<name>/` (or add missing apps). Outside a hub it makes a workspace beside the clone instead (see "Before a hub"). Either way it ends by asking the shell to `cd` into the new workspace (with the `jade shell install` wrapper; without it the path is printed on stdout). `-a` adds all apps without prompting; `--apps` adds exactly the named apps non-interactively (bypasses both `-a` and the prompt). A new workspace with only some of the hub's apps (via `--apps` or the prompt) gets `.jade-group.json` with `kind: "subset"` listing them, so status and doctor expect the others absent; apps added to it later join the list. New branches start from the bare repo's HEAD, or from `--from` (whichever of local `<from>` and `origin/<from>` is further ahead; an app where it doesn't exist is skipped). A branch that exists only on origin is checked out from it. |
| `jade fork <name> [--apps app1,app2] [-a] [--hub path]` | Make a new workspace from where you are and **move the uncommitted work into it**. Each app gets a new branch `<name>` at its source's HEAD commit (a detached HEAD works too). Staged, unstaged and untracked changes move across (staged stays staged); ignored files and nested repos stay behind, except `.env`, which is copied from the source worktree when the fork has none (falling back to the home clone's, or the hub's stored copy). The source ends clean and on the branch it was on. The source is the workspace you're in: in a hub, every app of `workspace/<x>/`, but from `main/` it asks which apps, as `jade new` does (or `-a` / `--apps`); before a hub, the apps of a jade workspace, or the clone you're in. In a folder of clones it asks, or takes `--apps` / `-a`. `--apps` narrows any of these. It refuses before changing anything when `<name>` already exists as a directory or branch, or when a source is mid-merge, rebase, cherry-pick, revert or bisect. If a worktree can't be made, the ones already made are removed. Work that won't apply in the fork goes back to the source; failing that, it stays in `git stash list` and jade prints the command to get it back. It ends by `cd`-ing to the same place in the fork (`api/src` → `<fork>/api/src`). |
| `jade workspace add --repo <app>` | From inside a feature workspace, add an app that's already in the hub to it (the meaning `workspace add <app>` takes at 1.0). `jade workspace add <name>` still creates a workspace but is **deprecated** (a warning on stderr): use `jade new <name>`. |
| `jade workspace list [--hub path]` | List workspaces and each app's current branch. |
| `jade list [--app <app> …] [--json] [--hub path]` | Every place `jade switch` can go: the default checkout (`main/` in a hub, the home clone before one), jade's workspaces, and worktrees made by hand with `git worktree add` (listed as **unmanaged**: jade never changes or removes them), each with its apps, branches and dirty state. `--app` (repeatable) keeps only targets holding those apps, and only their dirty state. Works in a hub, a clone or a folder of clones. |
| `jade switch [<target>]` | Move the shell into a target: `<name>` (a workspace's folder), `<name>/<app>` (one app), `^` (`main/`, or the home clone before a hub; `^/<app>` for one repo), `-` (the previous target), or an unmanaged one as `<app>@<branch>`. With no target it opens a picker (a terminal is needed; otherwise pass the target). Needs the shell wrapper to change the directory; without it, it prints the path on stdout (so `cd "$(jade switch feat)"` works) and a hint on stderr. |
| `jade shell install [--shell zsh\|bash\|fish]` / `jade shell init <shell>` | Install the shell wrapper once (it adds a line to your rc file that loads `jade shell init`), so `jade switch`, `jade new` and `jade fork` can change the shell's directory. |
| `jade review <ticket> [--pick app=branch] [--no-gh] [--dry-run]` | Build `workspace/<ticket>/` from the apps whose branch or open PR matches the ticket, each on its real branch. See [[jade-review]]. |
| `jade open [<workspace>] [--tmux]` | Open a workspace (current, or `main`) as a herdr-tui workspace, Rex session or tmux session labeled with its name: a root tab plus one per app. The backend follows where jade runs (herdr-tui pane, then a tmux client, then a Rex terminal; tmux from a plain terminal); `--tmux` forces tmux. An existing session with that label is reused. |
| `jade exec [-g workspace] [--apps a,b] [-p] [--shell] -- <cmd...>` | Run a command in every app of a workspace (current workspace by default), with `JADE_APP`, `JADE_WORKSPACE` and `JADE_HUB` set (plus the old names `JADE_GROUP` and `JADE_ROOT`); exits non-zero if any app failed. The command runs directly, with no shell; pass `--shell` and one quoted string for `&&`, pipes and the like. |
| `jade doctor [workspace] [--dry-run] [--add-missing] [--adopt] [--json]` | Apply the fixes `jade status` reports (drift in `main`, detached HEAD, missing `.env`; missing worktrees with `--add-missing`). Skips dirty worktrees, unfinished rebases or merges, detached commits on no branch, and branches checked out elsewhere (the detail says what to do); never overwrites an existing `.env` in a worktree; exits non-zero while problems remain (with `--dry-run`, while anything would be fixed). `--adopt` is for an older partial workspace that has no `.jade-group.json`, where every app it doesn't hold is reported missing: it records the apps it does hold as its subset. Preview with `jade doctor <workspace> --adopt --dry-run`; without `--dry-run` the ordinary repairs run too. It never replaces an existing `.jade-group.json`, even a broken one, and never adopts `main`. |
| `jade workspace remove <name> [-d] [-f] [--hub path]` | Remove the workspace's worktrees, then `workspace/<name>/`. **Cannot remove `main`.** It first checks every worktree and **refuses if any has uncommitted changes** (staged, unstaged or untracked), touching nothing; `-f` removes them anyway (and force-deletes unmerged branches with `-d`). Each worktree is removed with plain `git worktree remove`, and it stops at the first one git refuses (a locked worktree, say), keeping the rest. Then jade deletes its own `.jade-group.json` and any `.DS_Store`, and deletes the directory **only if nothing else is left**: other files keep it, and it says what's there. `-d` deletes branch `<name>` in the apps that have it locally (from `main/<app>` as reference), and says which ones it skipped as unmerged and which failed for another reason. |

## Reading `jade status`

`jade status` reports **two different things** depending on where it runs. Always know which one you asked for.

| Invocation | Output |
|---|---|
| From the hub itself (or any path in it outside a workspace) | **Hub summary**: jade version, the hub path, optional `org`, workspace names. |
| From inside `main/` or `workspace/<name>/` (at any depth) | **Workspace view** for that workspace: the workspace name, then one line per **installed** app with its branch. |
| `jade status <workspace>` | Workspace view for `<workspace>` from anywhere. Wins over `--summary`. |
| `jade status --summary` | Forces the hub summary even from inside a workspace. (`--root` is the deprecated old name.) |

The text workspace view is deliberately terse — workspace name plus installed apps and branches:

```
workspace: feat-auth
  cms       feat-auth
  frontend  feat-auth-a1b2c3d
```

Markers cover only what can contradict the branch or say where it stands: `[drift]` (in `main` only: branch ≠ the app's default branch), `[detached]` (detached HEAD), `[behind N]` (the branch lacks N commits of `origin/<default branch>`, as of the last fetch) and `[origin?]` (the branch shares no history with `origin/<default branch>`, so `origin` may be the wrong repository). Outside `main`, an app's branch may differ from the workspace name — branches are created with that name but can be switched or renamed afterwards, and that isn't a problem. Apps with **no worktree in this workspace are omitted** from the text view.

**`--json` is the full report — use it for anything beyond eyeballing branches.** It adds, per app, `tree` (staged/unstaged/untracked + `clean`), `env` (`present`/`sourceAvailable`), and `present: false` rows for apps missing from the workspace; plus `herdr` (herdr-tui) open/focused state and an `attention[]` array pairing each problem with the command that fixes it. `attention[].kind` is one of `branch-drift`, `detached-head`, `missing-worktree`, `missing-env`, `git-error`, `unpublished` (no remote yet; `jade doctor` leaves this one alone), `behind-default` (doctor leaves this alone too) and `origin-mismatch` (doctor reports it, you fix the remote). Per app, `base` is `{ref, behind, ahead, related}` against the app's `defaultBranch` (null when there's nothing to compare), and `originUrl` is origin's URL with credentials masked. Each app's `expectedBranch` is the branch it's created on (and what doctor re-attaches a detached HEAD to): the default branch in `main`, the branch recorded in `.jade-group.json` for a review or import workspace, else the workspace name. Drift is only measured in `main`.

```
--json (hub)       → {view:"hub", stage:"hub", version, hub, orgUrl, workspaces:[...]}
--json (workspace) → {view:"workspace", stage:"hub", workspace, hub, path, isMain, apps:[...], attention:[...], herdr?}
--json (no hub)    → {view:"standalone", stage, ...}   (see "Before a hub")
```

jade 0.4 also prints the old names beside the new ones (`root` beside `hub`, `groups` beside `workspaces`) for older scripts; read the new ones. Before 0.4 the hub view was `view:"root"`.

**When scripting or parsing, always pass `--summary` or an explicit `<workspace>`** — never rely on cwd. Branch on the `view` field, don't assume a shape.

Cost: the hub view is a pure directory scan; the text workspace view is a few local git calls per app (branch, default branch, the comparison with it); `--json` adds a status call and two config reads, plus a herdr-tui query. Nothing fetches, so `behind` reflects the last fetch (`jade update` refreshes it). Ahead/behind against a branch's own upstream is **not** reported.

## `jade list --json`

One object, for scripts and panels:

```
{stage, scope, hub, current, targets:[{name, path, kind, current, dirty, apps:[{name, path, branch, detached, head?, dirty}]}]}
```

- `stage` is `hub`, `solo`, `parallel`, `multi` or `folder`; `scope` is the hub, the home clone, or the folder holding the clones; `hub` is the hub's path, or `null` before a hub.
- `kind` is `default` (`main/`, or the home clone), `workspace` or `unmanaged`.
- `current` is the target cwd is in (`null` when none); `branch` is `null` when detached, with `head` the short hash.

## Before a hub: a clone or a folder of clones

Jade works without a hub. With no `.bare/` above cwd it works out where it is from the repos around it; it never moves anything. The **home** of a repo is the user's own clone: jade's worktrees hang off it, and jade never switches its branch.

| Stage (`jade status` names it) | Where you are |
|---|---|
| `solo` | A clone with no jade workspaces yet. |
| `parallel` | A clone (or one of its jade workspaces) with workspaces made from it. |
| `multi` | Jade workspaces that together use more than one clone. |
| `folder` | Not in a repo, but the folder's direct children are clones. |

- **`jade new <name>`** makes `<parent>/<name>/<repo>/` beside the clones it uses (`~/code/api` gets `~/code/feat/api`), each repo on a **new branch `<name>` from its default branch** (`origin/HEAD`, else `main`, else `master`; `--from <ref>` to start elsewhere). It prints each repo's base. Uncommitted work in the clone stays there. In a clone it uses that clone; inside a jade workspace, that workspace's repos; in a folder of clones it asks which (or `--apps a,b`, or `-a` for every clone in view); **never every repo by default**. The directory gets a marker (`.jade-group.json`, `kind: "standalone"`) recording the workspace's name and each repo's branch. A name that is already a directory without that marker is refused; a jade workspace of that name gets the missing repos added. A branch checked out elsewhere (say, in the clone itself) is refused, not renamed. Each clone's `.env` is copied into its new worktree if the worktree has none.
- **`jade fork <name>`** goes beside the clones like `new`, but from the current branch and carrying the uncommitted work (see the table above). The marker is the same.
- **`jade add <repo>`**, inside a jade workspace, brings another repo into it: `web` or `../web` is a clone in the workspace's parent directory, and a URL is first cloned there (`--name` picks the folder). The repo gets a worktree on the workspace's branch (new from its default branch, or the existing branch of that name), the marker gains it, and its clone's `.env` is copied in; the clone itself isn't touched. Refused, writing nothing: outside a workspace, a name that isn't a clone there (another workspace, a worktree, a plain folder), a URL whose folder already exists, a repo already in the workspace, and the workspace's branch checked out in that clone. `--new`, `-b`, `--remote` and `--public` need a hub. `jade workspace add --repo <name>` does the same for a clone by name. A clone made from a URL is kept if the worktree then fails.
- **`jade status`** prints the stage, the home clones with their default branch, jade's workspaces with each repo's branch (`[dirty]`, `[expected <branch>]` when it differs from the marker) and hand-made worktrees; in `solo` it suggests `jade new <name>`. `--json` is `{view:"standalone", stage, version, scope, homes, currentHome, current, workspaces:[{name, path, current, apps:[{name, path, present, home, branch, expectedBranch, detached, dirty}]}], unmanaged}`. There is no `hub` key: branch on `view`.
- **`jade list` / `jade switch`** work the same as in a hub; `^` is the clone (in a folder, `^/<repo>`).
- **`jade workspace remove <name>`** removes only a directory with jade's marker, under the same rules as in a hub (refuses uncommitted work without `-f`, stops at the first failure, keeps a directory with other files). Branches stay in the clones unless `-d`.
- A worktree made by hand (`git worktree add`) is **unmanaged**: listed and switchable, never changed or removed.
- Moving to a hub (`jade init` adopting the clones) isn't automatic. Suggest it when work spans three or more clones or `.env` files are copied around by hand; never run it unprompted.

## Agent workflow

When output isn't a terminal (as when an agent runs jade), it's plain lines tagged `ok`, `info`, `warn`, `error`, `done` or `-`, with errors on stderr. Prefer `--json` where a command has it (`status`, `doctor`, `workspace list`, `import`). Commands that would prompt need their flags instead, for example `jade new <name> -a` or `--apps a,b`.

0. **Find out where you are first:** `jade status --json` and branch on `view`. `hub` / `workspace` means the steps below apply; `standalone` means there's no hub (read `stage`, and see "Before a hub"): workspaces are `<parent>/<name>/<repo>/` beside the clones, not `workspace/<name>/`.
1. Run **`jade status --summary`** (or **`jade status --summary --hub <hub>`**) for the hub, version, org, and workspace names.
2. Run **`jade status <workspace>`** to see one workspace's apps and branches; add **`--json`** when you need dirty state, `.env` gaps, missing apps, or fix commands. Prefer it over **`jade workspace list`** when you care about *one* workspace; `jade workspace list` remains the way to see branches across *all* workspaces at once.
3. In jade, a **workspace** is either **`main/`** or **`workspace/<name>/`**, and the **hub** is the folder holding `.bare/`, `jade.json` and every workspace.
4. Edit and run git **inside** `main/<app>/` or `workspace/<name>/<app>/`, not inside `.bare/`.
5. **`jade new`, `jade fork` and `jade switch` don't move your working directory.** The shell wrapper isn't loaded in an agent's shell, so they print the target path on stdout (and a hint on stderr). Use that path: `cd "$(jade switch feat)"`, or work there with absolute paths.
6. After **`jade new`**, run **`jade status <name>`** to see each app's actual branch (a collision gives a uniquified name like `feat-auth-a1b2c3d`); `jade doctor <name> --dry-run` shows any fixes, and `jade doctor <name>` applies them.

## Migrating an existing project

Use this checklist whenever a project already exists on disk, whatever shape it's in.

1. **Look at the source before touching it.** Note its current branch, uncommitted work, stashes, other worktrees, submodules, nested repos, remotes beyond `origin`, and any merge or rebase in progress. Also find terminals, editors or agents whose working folder is inside it (`hc ls` in herdr), because those will need to move.
2. **Get it into an importable shape.** Stop and ask the user when this would change the source:
   - Not a git repo, or a repo with no commits: `jade import` refuses it. Ask before running `git init` or making a first commit. Commit with the identity the user's other repos use, and check that `.gitignore` keeps out secrets and build output.
   - A merge, rebase, cherry-pick or bisect in progress: ask the user to finish or abort it.
   - Inside the jade hub (but not under `.bare/`, `main/` or `workspace/`): import refuses it, so move it outside the hub first.
   - A linked worktree: import the main checkout instead.
3. **Choose where the work goes.** The checked-out branch and its uncommitted work go to `workspace/<branch>/`. Work on the default branch or a detached HEAD needs `-g <name>`. Pass `--name` when the folder name isn't the app name you want.
4. **Import:** `jade import <path> [--name <app>] [-g <workspace>] --json`. Read `blockers`, `notes` and `next` in the result: they already list what only the source has.
5. **Rebuild in the new worktree.** Ignored files aren't copied, so install dependencies and build following the project's own README, Makefile or package scripts, then run its tests. If something fails, run the same step in the source too, so you can tell whether the import caused it.
6. **Check:** `jade import <path> [--name <app>] --check --json`. Each blocker is data only the source has. Deal with it (push or import the branch, apply or export the stash, move the nested repo) and check again. Don't delete around a blocker.
7. **Review the notes with the user.** Ignored files are usually `node_modules` and build output, but they can also hold hand-made logs, local config or data. Ask before losing anything that isn't clearly regenerable. Recreate any hooks or per-repo config (`user.*`, LFS settings) the user wants.
8. **Remove the source:** `jade import <path> [--name <app>] --remove-source`. Never `rm -rf` it yourself.
9. **Repoint anything that used the old path.** That includes shells, editor workspaces, scripts and herdr spaces (`cd` their terminals into `main/<app>` or `workspace/<workspace>/<app>`).

## Pitfalls

- **`main` is special**: listed with other workspaces but lives at **`main/`** in the hub; **`jade workspace remove main`** is rejected.
- **`jade workspace remove` refuses uncommitted work.** Don't reach for `-f` on the user's behalf: show them what `remove` listed and let them commit, stash or discard it, or say to force. A directory that still holds files of theirs is kept after its worktrees go; tell them what's left rather than deleting it.
- **A Git checkout isn't a workspace just because it's under `workspace/`.** If `workspace/<name>/` (or `main/`) has its own `.git`, or a checkout sits beside a workspace's apps, jade didn't make it. Inside one, `jade status` shows the hub, and `exec`, `open`, `workspace update`, `fork` and a repairing `doctor` refuse rather than guess: name the workspace (`jade exec -g <workspace> …`, `jade doctor <workspace>`) or `cd` into it. Jade also refuses to create anything in one, so don't work around that by hand; pick another workspace name. An app's own hand-made worktrees are in `jade list` as `unmanaged`.
- **`jade add short-name`** requires **`orgUrl`** in `jade.json`; otherwise use a full git URL.
- **Folder name vs branch**: the workspace directory name is the *intended* branch for non-`main` workspaces; collisions can produce a different branch name, and branches may be switched or renamed later—**`jade status <workspace>`** shows the real branch. Neither is flagged; only `main` is checked for drift.
- **`jade status` is cwd-sensitive**: the same command prints a workspace list at the hub and a per-app report inside a workspace. Pass **`--summary`** or an explicit **`<workspace>`** whenever the shape matters.
- **A workspace can silently lack an app**: **`jade add`** run outside a workspace only creates worktrees in `.bare/` and `main/`, so default-shape workspaces miss it (a `subset` workspace doesn't expect it, so nothing is flagged there). The terse text view **omits** such apps — use **`jade status <workspace> --json`** to see them (`present: false`); **`jade new <workspace> --apps <app>`**, **`jade workspace add --repo <app>`** (from inside it) or **`jade doctor <workspace> --add-missing`** backfills.

- **Names are plain**: workspace and app names use letters, digits, `.`, `_` and `-`, starting with a letter or digit, so `jade new feat/login` is refused (use `feat-login`). Review tickets and branch, `--from` and `--url` values are refused when they start with `-`. Before a hub, a workspace can't share a name with one of the clones.
- **git never prompts.** jade runs git with `GIT_TERMINAL_PROMPT=0` and gh with `GH_PROMPT_DISABLED=1`, so an HTTPS remote that needs a password fails instead of asking. Fix it with a credential helper or an SSH URL rather than retrying. `JADE_GIT_BIN` / `JADE_GH_BIN` pin which executables jade runs.
- **`jade exec` doesn't use a shell**: `jade exec -- "npm i && npm test"` is refused. Pass `--shell` with one quoted string, or run separate commands.

- **`jade remove <app>` removes the app from the whole hub today.** Run inside a workspace it prints a notice on stderr: at 1.0 it will remove the app from that workspace only, and removing it from the hub will need `--hub` or the hub root.
- **Unpublished apps have no other copy**: an app from `jade create` lives only in `.bare/` until `jade publish`. `jade remove` refuses it (and apps with unpushed commits, uncommitted changes or worktrees made by hand) without `-f`. Don't pass `-f` for the user; tell them what would be lost. `jade update`, `jade workspace update` and `jade review` skip fetching unpublished apps.

## The MCP server

If `jade_*` MCP tools are available, they cover the same ground for the one directory the server was started in: `jade_context`, `jade_list` (`apps` filters, like `--app`), `jade_status` and `jade_doctor` only read, and `jade_doctor` is always a dry run. Two tools write: `jade_new` (`name` and `apps`) and `jade_doctor_adopt`, which is `--adopt` without the other repairs. Preview it with `jade_doctor` and `adopt: true`, show the user which apps would be recorded, then call it with `name` and `confirm: true`. For anything else, use the CLI.

## Where to install this skill

- **Project**: from the target repo root, run **`jade skills install`** (optional **`--project <dir>`**, **`--target cursor|claude|all`**) — auto-detects and copies bundled skills into **`.cursor/skills/`** and/or **`.claude/skills/`**.
- **Personal**: run **`jade skills install --scope user`** to install into **`~/.cursor/skills/`** and/or **`~/.claude/skills/`** for use across all projects.

Do not place custom skills under `~/.cursor/skills-cursor/` (reserved for Cursor).

## Out of scope here

For **`jade checkout`**, **`jade update`**, **`jade remove`** (app removal), and opinionated multi-app workflows, read the CLI help or a follow-up skill—this skill covers workspace **layout and lifecycle** only.
