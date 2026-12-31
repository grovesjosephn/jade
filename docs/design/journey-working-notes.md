# The jade journey

Status: intent, pre-build. Not a decision record: items are tagged by where they come from, and only
**[decided]** items are settled. Fold settled parts into ADRs as they are decided.

Tags:

- **[decided]**: the author has decided it.
- **[decided, from the council]**: both council reviewers raised it, the code confirms it, and the author
  accepted it (`~/.council/PaVSTA/`).
- **[verified]**: tried for real (see "In-place adoption" below).
- **[proposal]**: a gap filled in for discussion; not agreed.

## Intent

Jade should grow with its user. On day one it's only about making workspaces, and it's built on worktrees,
but the user never has to know about worktrees or bare repos. **[decided]**

The journey, in the author's words:

1. **One repo, one line of work.** Where most developers start.
2. **One repo, many lines of work.** The user, and the agents working for them, run parallel lines of work
   that overlap. Managing branches alone gets complicated. This is where jade starts to add value: each line
   of work gets its own workspace.
3. **Work spans repos.** A change no longer fits in one repo, and a single worktree isn't enough. A workspace
   per feature, holding several repos, makes sense.
4. **The hub.** At this point the hub makes the most sense.

Every stage is a place you can stay. Jade is a permanent tool at each stage, not a funnel into the hub. The
hub is the last stop for people who work across many repos, as the author does. **[decided]**

The user isn't asked which stage they're at; jade works it out from the workspaces and repos around the
current directory. **[decided]** Inferring the stage never moves anything. Any step that moves the user's
directories is confirmed first, because editors, shells and running agents sit in those paths.
**[proposal]**

## Stages

The names are for this document and can change. **[proposal]**

| Stage | What exists on disk | What jade adds |
| --- | --- | --- |
| **Solo** | One normal clone. | Nothing yet. |
| **Parallel** | One clone plus jade workspaces made from it. | Workspaces for parallel lines of work. |
| **Multi-repo** | Several clones, and workspaces holding worktrees of more than one. | Feature workspaces across repos. |
| **Hub** | `.bare/`, `jade.json`, `main/`, `workspace/`. | Registry, untouched `main/`, `.env` store, one root for everything. |

### The home clone

Before the hub, each app's git data lives in the user's own clone, and jade's worktrees hang off it. Call it
the app's **home**:

- before the hub: the user's clone
- in a hub: `.bare/<app>`

The home clone also plays the part of `main/`. It stays exactly where it was, and jade never switches its
branch, because it's the user's own checkout. **[proposal]**

(`GLOSSARY.md` uses **source** for the clone `jade import` brings in. "Home" is used here so the two don't get
mixed up. The glossary isn't changed until this settles.)

### Starting from the default branch before the hub

In a home clone, HEAD is whatever the user has checked out, not the default branch. Today's code assumes a bare
repo, where HEAD is the default branch:

- `gitGetDefaultBranch` reads `symbolic-ref HEAD` (`adapters/git.ts:78`).
- With no `--from`, `git worktree add -b` starts at HEAD (`adapters/git.ts:241`).

So "`new` starts from the default branch" isn't true before the hub until this is fixed. Detect the default
the way import does (`origin/HEAD`, then `main`/`master`, `adapters/git-import.ts:146-159`), pass it as the
start point, and print each app's base. The same wrong default feeds the `behind-default` check in
`status`. **[decided, from the council]**

### Where pre-hub workspaces live

A workspace goes in a sibling directory, `<parent>/<name>/<repo>/`. For example, `~/code/api` gets
`~/code/login/api`. **[decided]**

Why the extra `<repo>/` level, even for one repo: going from Parallel to Multi-repo is then `jade add web`
inside `~/code/login/`, which adds `~/code/login/web` beside `api` and moves nothing. The shape also matches
the hub's `workspace/<name>/<app>/`.

The cost: workspace directories sit among the user's other projects in `~/code`. A name that's already taken
in the parent directory is refused unless the directory carries jade's marker. **[decided, from the council]**

**Unresolved: two levels.** The author's original wording puts a workspace made in a folder of clones beside
that folder. For `~/code/services/{api,web}`, that's `~/code/<name>/{api,web}`. Workspaces made from a single
clone land inside its parent, in this case `~/code/services/<name>/api`. The same repos would then get
workspaces at two different levels, and rule 4's one-level scan of `services/` would see the inner workspaces
as children. The rule: a workspace always goes beside the home clones it uses, at `<homes' parent>/<name>/`.
A folder of clones counts as those clones' parent, and rule 4 skips marked directories. **[decided]**

### Inferring the stage

From the current directory, the first match wins. **[proposal]**, except rule 1 **[decided]**.

1. **A hub above the current directory** (`.bare/` in an ancestor) → Hub. The hub always behaves the same.
2. **Inside a jade workspace** (walk up to its marker). Read each app's `.git` file to find its home. One
   home among this workspace and its siblings → Parallel; more than one → Multi-repo.
3. **Inside a normal clone** → its linked worktrees whose workspace carries jade's marker. Any → Parallel
   (or Multi-repo, if one of those workspaces spans homes); none → Solo.
4. **Not in a repo, but direct children are clones** → a folder of clones. `jade new` here makes a
   Multi-repo workspace.
5. **Otherwise** → none. `jade new` explains what it needs.

Worktrees the user made by hand with `git worktree add` (no marker) aren't jade's. They're shown as
"unmanaged" in `list` and `status`, and `switch` can go to them, but jade never changes or removes them.
**[decided]**

Jade names the stage it inferred in `status` (and `--json`), so behaviour that depends on location is
visible, never a surprise. **[proposal]**

### The marker

Every workspace made before the hub gets a marker file at creation. It records the workspace name, kind, and
each app with its branch. **[decided, from the council]**

How the marker finds each app's home is split:

- Claude: read it from git at run time (`git rev-parse --git-common-dir`) and never store it, because a
  stored path goes stale when a clone moves.
- Codex: a versioned manifest that records the home checkout and its git common directory.

Proposal: read it from git, and store only what git can't tell you.

Proposal: reuse `.jade-group.json` with a new `kind` (older jade versions already read an unknown kind as
the default shape), or start a new file name, since CLAUDE.md says not to add uses of old names. Decide when
building.

## Moving between stages

| From → to | Trigger | What moves on disk |
| --- | --- | --- |
| Solo → Parallel | `jade new <name>` inside a clone | Nothing. Creates `<parent>/<name>/<repo>/`. |
| Parallel → Multi-repo | `jade add <repo>` inside a workspace, or `jade new <name>` in a folder of clones | Nothing. Adds `<workspace>/<repo>/`. A URL is cloned as a normal clone next to the existing homes. |
| any → Hub | `jade init`, always confirmed, because it moves things **[decided]** | Homes become `.bare/<app>` plus `main/<app>`, and workspaces move under `workspace/`. |

The first two are implicit: running the ordinary verb is enough. Only the move to Hub relocates anything, so
it's the one explicit, confirmed step. Jade never creates a hub on its own. Instead, the bundled skills and
agents learn the signs that a hub would help and suggest `jade init`; they never run it unprompted.
**[decided]**

Signs worth teaching the skills: **[proposal]**

- workspaces span three or more homes
- the same `.env` is copied around by hand
- the user keeps `cd`-ing into a home clone to update the default branch
- an agent needs a clean default-branch checkout that nobody is working in

### In-place adoption

**[verified]** only for what ran: one clone on its default branch, with no remote and no stash. It had
staged, unstaged and untracked changes, and one dirty sibling workspace on branch `login`.

Not yet tried: a clone with a remote, a clone with stashes, a clone in the middle of a merge or rebase, a
clone on a feature branch, and several workspaces.

The steps:

1. Move the clone's `.git` to `hub/.bare/api` and set `core.bare=true`.
2. Move the workspace folder to `hub/workspace/login/` and run `git worktree repair <path>`.
3. Create `hub/main/api` with `git worktree add --no-checkout <path> main`, copy the old index into the new
   worktree's admin directory, and move the clone's files over.

Afterwards both checkouts showed the same branch and the same staged, unstaged and untracked state. `git
worktree list` showed the bare repo, `main/api` and `workspace/login/api`.

Why this is better than rebuilding: nothing is copied or replayed. Because the whole `.git` moves, stashes,
hooks, config, reflog and every local branch should come along. That's inferred, not tested. Today's `jade
import` copies only refs. Rebuilding is no longer needed,
and the paths change only once, at this step.

Still to handle:

- **A home clone on a feature branch.** It must not become `main/` on that branch, which would show up as
  drift. Like import, give it a workspace named after its branch, and check out the default branch fresh in
  `main/`.
- **Where the hub goes.** If the homes sit in `~/code` next to unrelated repos, the hub can't be `~/code`. So
  `jade init <dir>` makes a new directory and moves only the homes that jade's workspaces use.
- **Remote config.** Check that the clone's fetch refspec and `origin/HEAD` suit how jade's bare repos expect
  to be set up.
- **Recovery.** Each step needs a way back if it fails halfway.

## The verbs

**[decided]** The verbs:

- `jade new <name>` makes a workspace from the default branch, and uncommitted work stays in the home clone.
- `jade fork <name>` makes a workspace from the current branches and moves uncommitted work into it, as import
  does. That's safe because the new worktree starts on the same commit.
- `jade add <repo>` brings a repo into the current workspace. In a hub it also registers the app if it's new.
- `jade switch [name]` moves the shell into a workspace (a picker with no name), and `jade list` shows every
  worktree in view. See "Navigation" below.
- The long forms are `jade workspace new` and `jade workspace add` (a repo). The goal is that nobody needs the
  `workspace` prefix: the top-level verbs work out which workspace you're in from the current directory.

The table below is a **[proposal]** throughout.

### Scope before the hub

Solo and Parallel stay **good enough and simple**. **[decided]**

- **In scope:** `new`, `fork`, `add`, `list`, `switch`, `remove`, a `cd` into the workspace, and a hook that
  runs after a workspace is created.
- **Out of scope:** a local merge pipeline, LLM commit messages, a statusline, and the rest of what
  single-repo tools such as Worktrunk already do well.
- **Where the effort goes:** the moves to Multi-repo and the Hub, which no other tool covers.

### Navigation: `switch` and `list`

Modelled on Worktrunk's `wt switch` and `wt list`. **[decided]**

- **`jade list`** shows every worktree of the repo, or repos, in view: jade's workspaces and the ones made by
  hand ("unmanaged"), at every stage. This replaces "unmanaged worktrees are never touched": they're listed
  and can be switched to, but jade still never changes or removes them.
- **`jade switch [name]`** moves the shell into a workspace. With no name it opens a picker. `jade new` and
  `jade fork` switch into the new workspace when they finish.

Details still to settle: **[proposal]**

- A child process can't change its parent shell's directory, so `switch` needs a shell wrapper, installed
  by something like `jade shell install`. Without it, `switch` prints the path.
- Inside a multi-repo workspace, `switch` lands at the workspace root. `switch <name>/<repo>` goes to one
  repo.
- Worktrunk-style shortcuts: `^` for the default checkout (the home clone, or `main/` in a hub), `-` for
  the previous workspace, and `pr:N` to hand off to `review`.
- `list --json` for scripts and the herdr-app panel.

### Rolling out the rename

`jade workspace add <x>` currently creates workspace `x`. Under the new verbs it adds repo `x`. One spelling
can't safely mean both things at once:

- **Guessing from the argument is fragile.** A workspace can share a name with an app (`api`), and a wrong
  guess either creates a workspace or adds a repo nobody asked for.
- **Existing callers would break silently.** The herdr-app mod creates workspaces with `jade workspace add
  <name> --all` (`packages/herdr-app/mods/jade/main.js:222`). The herdr-tui switcher, `README.md` and the
  `jade-workspace` and `jade-setup` skills all tell people to run it. An older mod paired with a newer jade
  would start adding repos instead of creating workspaces.

So it changes in phases: **[proposal]**

1. **Next release.** Add `jade new`, `jade fork`, `jade workspace new`, and `jade add` scoped to the current
   workspace. `jade workspace add <name>` keeps creating workspaces and prints a deprecation warning on
   stderr pointing to `jade new`. Update the mod, the switcher, the README and the skills to the new verbs.
2. **1.0** (called out in the CHANGELOG). **[decided]** `jade workspace add` switches to adding a
   repo. Until then, adding a repo through the long form is spelled `jade workspace add --repo <x>`, which is
   never ambiguous, so scripts can move early.
3. **Eventually.** If the top-level verbs cover everything, the `workspace` group stays only for `list`,
   `remove` and `update`, or becomes aliases of top-level verbs too.

Each cell says what the command does at that stage. "Same" means the same as the cell to its left.

| Command | Solo | Parallel | Multi-repo | Hub |
| --- | --- | --- | --- | --- |
| `new <name>` | Makes the first workspace (default branch; work stays in the clone) | Another workspace | Workspace with the chosen repos (picker / `--apps` / `-a`; never every repo by default **[decided, from the council]**) | As `workspace add` today |
| `add <repo>` | n/a (no workspace yet) | Adds a second repo: becomes Multi-repo | Adds a repo to this workspace | Registers the app if new (today's `add`), and puts a worktree in this workspace when run inside one |
| `list` | "no workspaces" | Workspaces of this repo | Workspaces across the homes in view | As today |
| `status` | Names the stage, suggests `new` | That workspace's apps, or the repo's workspaces | Same, across repos | As today |
| workspace `remove` | n/a | Safe remove (below) | Same | As today, plus the safety rules |
| `open` | Opens the clone | Root tab plus one per app | Same | As today |
| `exec` | Runs in the clone | Runs in each app | Same (most useful here) | As today |
| `checkout` | n/a | Branch in one app | Same | As today |
| `update` | Fetch; fast-forward the clone only if it's clean and on the default branch | Same, per home | Same | Fetch and fast-forward `main/` |
| workspace `update` | n/a | Merge the default branch into the workspace | Same | As today |
| `doctor` | n/a | Drift, detached HEAD, missing apps from the marker | Same | As today, plus `.env` checks |
| `env sync` | n/a | Copy each home clone's `.env` into its worktrees | Same | From `.env/<app>/` |
| `review <ticket>` | n/a | Workspace on a PR's branch | Across homes in view | Across every app |
| `fork <name>` (idea) | From the current branch, and carries uncommitted work | Same | From each app's current branch | Same |
| `init` | Adopts the clone in place, as `main/` in a new hub directory (never an empty hub in or above the clone, which would then win rule 1) | Adopts in place (above) | Same | n/a |
| `create` / `publish` / `import` | See "Overlaps" | | | |

Safe `remove` before the hub: **[decided, from the council]**

- refuse a directory without jade's marker
- remove each app's worktree with `git worktree remove` without `-f` (today's code always forces,
  `adapters/git.ts:329`)
- stop on a dirty worktree unless `--force`
- delete only directories that are empty afterwards (today's code deletes recursively,
  `commands/workspace/remove.ts:92`)
- leave branches in the home clone unless `--delete-branches`

### What only the hub gives

Most daily verbs work before the hub, so the hub has to earn its move. What it alone offers: **[proposal]**

- **An untouched `main/`.** Jade owns it and keeps it current. Before the hub, the default-branch checkout is
  the user's own clone, so jade must tiptoe around it.
- **A registry** (`jade.json`). Add apps by short name from `orgUrl`, a stable app order, and apps known even
  with no checkout anywhere.
- **A `.env` store** (`.env/<app>/`) that belongs to no checkout.
- **One root for everything.** Hub-wide `status --summary`, the herdr-app panel, `open` from anywhere, and
  `review` across all apps.
- **No shared working copy.** Before the hub, every worktree depends on a clone the user also works in;
  there the bare store is nobody's checkout.

### One tool or two

Recommendation: **one tool**. **[proposal]**

The verbs are the same at every stage; only where homes live and where workspaces go changes. In code, that's
one resolver:

- `resolveHub` today returns a hub or null.
- It's replaced by a context: the stage, the apps in view, and each app's home path (a `repoPath` on
  `ResolvedApp`, as the council suggested), plus the rule for where workspaces go.

Commands then stop rebuilding `.bare/<app>` paths by hand; about a dozen places do that today. Two tools
would duplicate every verb for no gain.

### Overlaps with existing commands **[proposal]**

- **`jade create`** makes a new local-only repo as an app: a fresh repo plus its `main/` worktree, with no
  remote until `jade publish`. It sits awkwardly next to `jade new`; the two are near synonyms. Fold it into
  `jade add --new <name>`: add a repo to this workspace that doesn't exist yet. `create` stays as an alias.
  **[decided]**
- **`jade import`** (brings an outside clone into a hub) becomes `jade add <path>` at the Hub stage, using
  the same moves as in-place adoption, so it keeps stashes and hooks. `import` stays as an alias, and so does
  `--check`. **[decided]**
- **`jade remove <app>`** takes the app out of the current workspace: its worktree is removed safely, without
  `-f`, under the same rules as safe workspace removal. Removing an app from the hub entirely (its bare clone
  and every worktree) needs the hub root or `--hub`. Like `workspace add`, this changes the meaning of an
  existing verb, so it follows the same phases: a warning in the next release, and the switch at 1.0.
  **[decided]**

## Open questions

### Needs the author

None right now. The items under "Still open" can be settled while building.

### Accepted from the council **[decided]**

- **Naming a workspace after the home clone's checked-out branch** is refused with a clear message. Today it
  quietly makes a suffixed branch (`adapters/git.ts:206-219`).
- **Existing branches keep their upstream.** Today `gitWorktreeAdd` resets it to `origin/<name>`
  (`adapters/git.ts:192-196`), which is surprising in the user's own clone. (Raised by Codex only.)
- **Discovery in unfamiliar directories** uses the `untrusted` git runner (`adapters/git-process.ts`).
  (Raised by Claude only.)
- **Multi-repo scan.** One level only. Skip bare repos, submodules, linked worktrees and jade's own workspace
  folders.
- **The herdr-app mod** gets its own `view` value for pre-hub workspaces, since today it finds a hub with
  `jade status --root --json`. (Raised by Claude only.)
- **The documented git minimum** goes up to what adoption and import need: 2.29 for `worktree repair` and 2.31
  for `--path-format=absolute`. (Raised by Claude only.)

### Still open

- **How the marker finds each app's home.** The council split: read it from git at run time (Claude), or
  record it in a versioned manifest (Codex). The proposal is to read it from git and store only what git
  can't tell you.
- **The marker's file name.** Reuse `.jade-group.json` with a new kind, or start a new name.
- **Worth borrowing from Worktrunk** (not yet accepted):
  - back up uncommitted changes to a ref before a forced remove
  - merge detection that catches squash merges, for `--delete-branches`
  - `.worktreeinclude`, to copy any gitignored file and not only `.env`
- **Layout.** Worktrunk's `myproject.feature-auth` says which project a folder belongs to. A configurable path
  template would let people choose, while `<name>/<repo>/` stays the default.

### Already decided

- Standalone is permanent. Every stage is a place you can stay, and the hub is the last stop.
- `new` starts from the default branch and leaves uncommitted work in the home clone. `fork` starts from the
  current branches and moves the work.
- The hub is created only through a confirmed `jade init`. Skills and agents may suggest it, never run it.
- Adoption converts in place (git moves and `worktree repair`), not by rebuilding. The prototype passed;
  more cases still need testing (see "In-place adoption").
- A pre-hub workspace always lives beside the home clones it uses.
- A hub above the current directory always wins.
- `create` folds into `add --new`, and `import` into `add <path>`.
- `remove <app>` takes the app out of the current workspace. Removing it from the hub needs the hub root or
  `--hub`.
- Before the hub, jade stays good enough and simple (`new`, `fork`, `add`, `list`, `switch`, `remove`, a `cd`,
  and a hook after creating a workspace). The effort goes into the moves to Multi-repo and the Hub.
- `jade list` and `jade switch` work at every stage, and cover unmanaged worktrees too.
- The council's findings are accepted (see above).
- Verbs: `new`, `fork` and `add` at the top level, `workspace new` and `workspace add` as long forms, with the
  long form's change of meaning rolled out in phases. The switch lands at 1.0.
