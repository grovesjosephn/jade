# Workspace verification

## Creation

The Blood model and Bun replay cover hub-mode `jade new` with three selected apps in a hub of four. The model exhausts 26 scenarios, varying whether the workspace branch already exists and whether a failure or cancellation happens immediately before or after Git adds a worktree.

The [creation fixtures](new.json) record which worktrees exist after the first attempt, which apps are recorded in workspace metadata, and whether a clean retry completes an incomplete workspace. The replay injects faults at the worktree creation boundary with mock Git and checks the resulting filesystem and metadata.

## Removal

The Blood model and Bun replay cover hub-mode `jade workspace remove --delete-branches` with three ordered repositories and no `--force`. The model exhausts 26 scenarios. The last worktree is clean or dirty, and the first attempt has either no fault or one failure or cancellation immediately before or after Git removes a worktree.

The [removal fixtures](remove.json) record the number of worktrees removed on the first attempt, whether every branch survived that attempt, and whether a clean retry after a fault completes the removal. The replay runs Jade’s command with a temporary filesystem and mock Git, and injects each fault at the worktree removal boundary. Branches start eligible for deletion.

## Fork

The Blood model covers two selected apps and all four combinations of clean and dirty source checkouts. For each combination, it runs an ordinary fork and injects a fault in each app in turn. The 92 scenarios include preflight refusals, worktree creation errors, an unexpected destination commit, and failures while stashing, applying, restoring or dropping work. The model treats each dirty checkout as one stashable unit and assumes a failed apply leaves its target unchanged.

The [fork fixtures](fork.json) record the worktrees and workspace metadata left after the operation, where uncommitted work remains, and the result reported for each app. The replay runs Jade’s fork workflow with a temporary filesystem and mock Git. The fork tests also exercise cancellation and recovery with real Git.

## Main update

The Blood model covers hub-mode `jade update` on the `main` workspace. It exhausts 64 combinations across two apps, each with a missing checkout, a local-only repository, a current or behind branch, conflicting uncommitted changes, a diverged branch, an unreachable remote, or a failure during origin inspection.

The [update fixtures](update.json) record which apps attempt a fast-forward pull, which pull successfully, which fail or are local-only, and which branch heads advance. The replay injects Git outcomes and checks that Jade continues to process the remaining apps after a failure.

## Workspace update

The Blood model covers hub-mode `jade workspace update` on a feature workspace. It exhausts 100 ordered combinations across two apps. Each app can have a missing checkout, a local-only repository, an origin inspection or default-branch lookup failure, an unreachable remote, an up-to-date or behind branch, a branch that has diverged and merges cleanly, a merge conflict, or uncommitted changes that overlap incoming changes and block the merge. The behind case uses a configured default branch. The remaining scenarios that reach branch resolution attempt to discover it.

The [workspace update fixtures](workspace-update.json) record default-branch lookup, fetch and merge attempts, and which apps merge successfully, are already up to date, fail, or are local-only. The replay injects Git outcomes and checks that Jade continues to process the remaining apps after a failure. Real Git tests check that conflicts remain recoverable, uncommitted edits survive a refused merge, and cancellation lets an active merge finish before stopping.

## Doctor

The Blood model covers `jade doctor main` in a hub with two apps. Each app can be healthy, on another branch, detached, dirty, detached with commits on no branch, or in the middle of a rebase. Its default branch can be checked out in another worktree, its worktree can be missing (with the default branch free or taken), its root `.env` can be missing, or Git can fail to read it. The 214 scenarios come from three sets rather than every combination:

- all 121 ordered pairs of those conditions with `--add-missing`
- 33 runs without `--add-missing`, with `--dry-run`, or with both, where the second app is on another branch
- 60 runs with one fault in either app, while the other is healthy, on another branch or missing. The fault hits the worktree listing, or happens immediately before or after a checkout, a worktree addition or an `.env` copy.

The [doctor fixtures](doctor.json) record which apps are reported as fixed, fixable or unresolved, which changed, which are healthy afterwards, and the exit status. They also record a second run without the fault, which for a dry run is the real run it predicted. The replay runs Jade’s command with a temporary filesystem and mock Git, and compares the report with the resulting branches, worktrees and `.env` files. The model has one problem per app and treats all of an app’s `.env` files as one copy. A copy that fails after writing is modeled as leaving no root `.env`.

Real Git tests check that commits on no branch and unfinished rebases and merges survive, that a failing `post-checkout` hook doesn’t hide a completed fix, that a branch or registration Git can’t use is reported in both real and dry runs, and that cancellation lets an active checkout finish before stopping. Separate tests cover `--adopt` when the metadata write fails and nested `.env` copies. Remote mismatches and changes made by other processes during a run are not modeled.

## Running verification

Run these commands from the repository root after `bun install`.

| Command | What it runs |
| --- | --- |
| `bun run verify:replay` | Replays the checked-in fixtures with Bun. |
| `bun run verify:model` | Runs the Blood invariant tests and compares each model’s output with its checked-in fixtures. |
| `bun run verify:generate` | Runs the Blood invariant tests and refreshes all fixture files. |
| `bun run verify` | Checks each model against its fixture file, then runs the replays. |

The model commands use [Blood v0.0.22](https://github.com/anomalyco/blood/releases/tag/v0.0.22). Unpack the release for your platform, keep its contents together, and put the directory on `PATH` or set `BLOOD_BIN` to the executable's absolute path. The replay and the regular Bun test suite use the checked-in fixtures without requiring Blood.
