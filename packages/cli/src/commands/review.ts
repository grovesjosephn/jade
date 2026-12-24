import { defineCommand } from "citty";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { requireHub } from "../core/require-hub.ts";
import { CommandFailed } from "../runtime/errors.ts";
import { callResult } from "../runtime/instrument.ts";
import { effectCommand, runCommand } from "../runtime/runtime.ts";
import { Config, Files, Git, core } from "../runtime/services.ts";
import { resolve } from "path";
import { intro, outro, log, spinner } from "../adapters/ui.ts";
import { directCheckoutProblem } from "../core/hub-scan.ts";
import { getBarePath, getWorkspacePath } from "../core/layout.ts";
import { isUsableName } from "../core/names.ts";
import {
  addReviewApp,
  type AppMatch,
  findPrMatches,
  matchApp,
  parsePicks,
  planReview,
  type ReviewApp,
  type ReviewBuild,
  type ReviewNote,
  type ReviewPlan,
  saveReview,
} from "../core/review.ts";
import { resolveWorkspace } from "../core/workspace.ts";
import type { GitBackend } from "../adapters/git/backend.ts";
import type { FileSystemBackend } from "../adapters/fs-backend.ts";
import type { ConfigBackend } from "../core/config-backend.ts";
import { readWorkspaceMeta } from "../core/workspace-meta.ts";
import { ghRepoPrefix, runGh as defaultRunGh, type GhRunner } from "../adapters/gh.ts";
import { normalizeOrgUrl } from "../core/repo-url.ts";
import { hubArgs } from "../core/hub.ts";
import { withWork } from "../runtime/run-context.ts";

interface ReviewArgs {
  ticket: string;
  apps?: string;
  pick?: string;
  gh?: boolean;
  dryRun?: boolean;
  hub?: unknown;
  workspace?: unknown;
}

const refuse = (message: string) => new CommandFailed({ message });

/** The review's workspace, new or from an earlier run, and the apps to search; refuses what can't be one */
const findReview = Effect.fn("jade.review.find")(function* (hub: string, ticket: string, appsArg: string | undefined) {
  // The ticket becomes a workspace and branch name and goes into a `gh` search, so it has to be a plain id.
  if (!ticket || ticket === "main" || !isUsableName(ticket)) {
    return yield* refuse(`Invalid ticket id '${ticket}'`);
  }

  const blocked = yield* core("directCheckoutProblem", (b) => directCheckoutProblem(hub, ticket, b.fs));
  if (blocked) return yield* refuse(`Can't review into workspace/${ticket}/: ${blocked}`);
  const workspace = yield* core("resolveWorkspace", (b) => resolveWorkspace(hub, ticket, b.fs));
  const path = getWorkspacePath(hub, ticket);
  const meta = workspace.exists ? yield* core("readWorkspaceMeta", (b) => readWorkspaceMeta(path, b.fs)) : null;
  if (workspace.exists && !meta) {
    return yield* refuse(
      `workspace/${ticket}/ already exists and wasn't created by 'jade review'. ` +
        `Remove it first or pick another name.`
    );
  }

  const known = workspace.apps.map((a) => a.name);
  let apps = known;
  if (appsArg !== undefined) {
    const requested = appsArg.split(",").map((a) => a.trim()).filter(Boolean);
    const unknown = requested.filter((a) => !known.includes(a));
    if (unknown.length > 0) {
      return yield* refuse(`Unknown app(s): ${unknown.join(", ")}. Available: ${known.join(", ")}`);
    }
    apps = known.filter((a) => requested.includes(a));
  }
  if (apps.length === 0) {
    return yield* refuse(`No apps found. Add apps with 'jade add <repo-url>'`);
  }

  const build: ReviewBuild = {
    hub,
    path,
    existed: workspace.exists,
    meta: meta ?? { kind: "review", ticket, branches: {} },
    created: [],
  };
  return { build, apps, present: new Set(workspace.apps.filter((a) => a.present).map((a) => a.name)) };
});

/**
 * One app's branches and PRs for the ticket. Fetches first: a bare clone's
 * branch list is only as fresh as its last fetch, and PR branches are usually
 * recent pushes. Not in core because a failed fetch is only a warning: as one
 * Promise it would take a Ctrl-C's killed fetch for that and search on.
 */
const searchApp = Effect.fnUntraced(function* (
  bareRepoPath: string,
  app: string,
  ticket: string,
  repoPrefix: string | null,
  runGh: GhRunner
) {
  const git = yield* Git;
  // An unpublished app has nothing to fetch and no PRs; its local
  // branches can still match.
  const published = yield* git.hasOrigin(bareRepoPath);
  if (published) {
    const fetched = yield* callResult(git.fetch(bareRepoPath));
    if (Result.isFailure(fetched)) {
      log.warn(`${app}: fetch failed, searching cached branches only\n  ${fetched.failure}`);
    }
  }

  const listed = yield* callResult(git.listBranches(bareRepoPath));
  if (Result.isFailure(listed)) log.warn(`${app}: could not list branches: ${listed.failure}`);

  const prs =
    repoPrefix && published
      ? yield* core("findPrMatches", () => findPrMatches(runGh, repoPrefix, app, ticket))
      : [];
  return matchApp(app, ticket, Result.isSuccess(listed) ? listed.success : [], prs);
});

const searchApps = Effect.fnUntraced(function* (
  hub: string,
  apps: string[],
  ticket: string,
  repoPrefix: string | null,
  runGh: GhRunner
) {
  const s = spinner();
  s.start(`Searching ${apps.length} app(s) for '${ticket}'`);
  const matches: AppMatch[] = [];
  for (const app of apps) {
    s.message(`Searching ${app}`);
    matches.push(
      yield* searchApp(resolve(getBarePath(hub), app), app, ticket, repoPrefix, runGh).pipe(withWork({ app }))
    );
  }
  s.stop(`Search complete`);
  return matches;
});

function warnAboutMatches(matches: AppMatch[], { rejectedPicks, ambiguous }: ReviewPlan): void {
  for (const { app, picked, candidates } of rejectedPicks) {
    log.warn(`${app}: --pick '${picked}' isn't one of its candidates (${candidates.join(", ") || "none"})`);
  }
  for (const m of ambiguous) {
    log.warn(`${m.app}: ambiguous, ${m.branches.length} candidates: ${m.branches.join(", ")}`);
  }
  for (const m of matches) {
    for (const branch of m.unreachable) {
      log.warn(`${m.app}: PR branch '${branch}' isn't on origin (fork?), skipped`);
    }
  }
}

function printNote({ app, branch }: ReviewApp, note: ReviewNote): void {
  switch (note.kind) {
    case "branch-taken":
      log.warn(
        `${app}: '${branch}' is checked out in another workspace, so this one is on '${note.actual}' (same commit)`
      );
      break;
    case "fast-forwarded":
      log.info(`${app}: fast-forwarded ${branch} to origin/${branch}`);
      break;
    case "diverged":
      log.warn(`${app}: local '${branch}' has diverged from origin/${branch}; left as is`);
      break;
  }
}

/**
 * Create the worktrees, directly on the matched branches; returns the apps
 * that failed. Each app is all or nothing: Ctrl-C stops between apps, and what
 * was made by then is still recorded.
 */
const checkOut = Effect.fnUntraced(function* (build: ReviewBuild, toCreate: ReviewApp[], ticket: string) {
  const files = yield* Files;
  yield* files.mkdirp(build.path);
  const save = core("saveReview", (b) => saveReview(build, b.fs));
  const failed: string[] = [];
  const s = spinner();
  s.start(`Creating workspace/${ticket}/`);
  yield* Effect.gen(function* () {
    for (const m of toCreate) {
      const add = core("addReviewApp", (b) => addReviewApp(build, m, b, (note) => printNote(m, note)));
      const added = yield* Effect.uninterruptible(callResult(add.pipe(withWork({ workspace: ticket, app: m.app }))));
      if (Result.isFailure(added)) {
        log.warn(`${m.app}: could not create worktree on '${m.branch}': ${added.failure}`);
        failed.push(m.app);
      }
    }
  }).pipe(Effect.onInterrupt(() => save.pipe(Effect.andThen(Effect.sync(() => s.stop(`Stopped`))))));
  s.stop(`Done`);
  yield* save;
  return failed;
});

const withPr = ({ pr }: ReviewApp) => (pr === undefined ? "" : ` (PR #${pr})`);

function printReport(ticket: string, plan: ReviewPlan, { created, meta }: ReviewBuild): void {
  const { matched, ambiguous, none } = plan;
  const alreadyPresent = matched.filter((m) => m.present);
  if (created.length > 0) {
    const lines = matched
      .filter((m) => created.includes(m.app))
      .map((m) => `  ${m.app} → ${meta.branches[m.app] ?? m.branch}${withPr(m)}`);
    log.success(`Checked out:\n${lines.join("\n")}`);
  }
  if (alreadyPresent.length > 0) {
    log.info(`Already in this review: ${alreadyPresent.map((m) => m.app).join(", ")}`);
  }
  if (ambiguous.length > 0) {
    log.warn(
      `Ambiguous, left out: ${ambiguous.map((m) => m.app).join(", ")}\n` +
        `  Choose with: jade review ${ticket} --pick ${ambiguous.map((m) => `${m.app}=<branch>`).join(",")}`
    );
  }
  if (none.length > 0) log.info(`No match: ${none.join(", ")}`);
}

const reviewEffect = Effect.fn("jade.review")(function* (args: ReviewArgs, runGh: GhRunner = defaultRunGh) {
  const hub = yield* requireHub(args);
  const config = yield* Config;
  const reported = () => new CommandFailed({ message: "", silent: true });

  const ticket = args.ticket.trim();
  const { build, apps, present } = yield* findReview(hub, ticket, args.apps);
  intro(`Review ${ticket}`);

  const { orgUrl } = yield* config.readConfig(hub);
  const repoPrefix = args.gh && orgUrl ? ghRepoPrefix(normalizeOrgUrl(orgUrl)) : null;
  const matches = yield* searchApps(hub, apps, ticket, repoPrefix, runGh);
  const plan = planReview(matches, parsePicks(args.pick ?? ""), present);
  const { matched, ambiguous } = plan;
  warnAboutMatches(matches, plan);

  if (matched.length === 0) {
    if (ambiguous.length === 0) log.info(`No branch or open PR matches '${ticket}'.`);
    outro(`Nothing to create`);
    if (ambiguous.length > 0) return yield* reported();
    return;
  }
  const toCreate = matched.filter((m) => !m.present);
  if (args.dryRun) {
    for (const m of matched) log.info(`${m.app}: ${m.branch}${withPr(m)}`);
    outro(`Dry run: would create workspace/${ticket}/ with ${toCreate.length} app(s)`);
    return;
  }

  const failed = yield* checkOut(build, toCreate, ticket);
  printReport(ticket, plan, build);
  if (failed.length > 0) {
    outro(`Finished with problems`);
    return yield* reported();
  }
  outro(`Review ready: cd workspace/${ticket}`);
});

export function makeReviewCommand(
  git?: GitBackend,
  fs?: FileSystemBackend,
  config?: ConfigBackend,
  runGh: GhRunner = defaultRunGh
) {
  return effectCommand(
    defineCommand({
      meta: {
        name: "review",
        description:
          "Build workspace/<ticket>/ with only the apps that have a branch or open PR for a ticket, each on its real branch",
      },
      args: {
        ticket: {
          type: "positional",
          description: "Ticket id to search for in branch names and PR titles (e.g. JADE-01)",
          required: true,
        },
        apps: {
          type: "string",
          description: "Comma-separated apps to search (default: all apps)",
        },
        pick: {
          type: "string",
          description: "Resolve ambiguous apps: comma-separated app=branch pairs (e.g. api=feat/JADE-01-b)",
        },
        gh: {
          type: "boolean",
          description: "Also search open PR titles with gh (use --no-gh to skip)",
          default: true,
        },
        dryRun: {
          type: "boolean",
          description: "Report matches without creating anything",
          default: false,
        },
        ...hubArgs,
      },
      async run({ args }) {
        await runCommand(
          reviewEffect(
            {
              ...args,
              ticket: args.ticket as string,
              apps: args.apps as string | undefined,
              pick: args.pick as string | undefined,
              gh: Boolean(args.gh),
              dryRun: Boolean(args.dryRun),
            },
            runGh
          ),
          { name: "review", backends: { git, fs, config } }
        );
      },
    })
  );
}

export default makeReviewCommand();
