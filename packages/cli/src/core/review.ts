import { resolve } from "path";
import type { FileSystemBackend } from "../adapters/fs-backend.ts";
import type { GhRunner } from "../adapters/gh.ts";
import type { GitBackend } from "../adapters/git/backend.ts";
import { copyEnvToWorktree } from "./env.ts";
import { getBarePath } from "./layout.ts";
import { writeWorkspaceMeta, type WorkspaceMeta } from "./workspace-meta.ts";

/**
 * `jade review <ticket>`: which branch each app has for a ticket, and a
 * worktree on it. commands/review.ts asks, prints, and runs these in order.
 */

/**
 * Does a branch name or PR title reference the ticket? Case-insensitive, and
 * bounded on both sides so JADE-1 doesn't match JADE-12 or XJADE-1.
 */
export function matchesTicket(text: string, ticket: string): boolean {
  const escaped = ticket.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^a-z0-9])${escaped}($|[^a-z0-9])`, "i").test(text);
}

interface PrMatch {
  number: number;
  title: string;
  branch: string;
}

/** The app's open PRs whose title references the ticket */
export async function findPrMatches(
  runGh: GhRunner,
  repoPrefix: string,
  appName: string,
  ticket: string
): Promise<PrMatch[]> {
  const out = await runGh([
    "pr",
    "list",
    "--repo",
    `${repoPrefix}/${appName}`,
    "--state",
    "open",
    "--search",
    `${ticket} in:title`,
    "--json",
    "headRefName,title,number",
  ]);
  // PR search is an extra on top of branch-name matching: if gh is missing,
  // logged out or fails, fall back to branch names only.
  if (!out.ok) return [];
  try {
    const prs = JSON.parse(out.output) as { headRefName?: string; title?: string; number?: number }[];
    return prs
      .filter((pr) => pr.headRefName && pr.title && matchesTicket(pr.title, ticket))
      .map((pr) => ({ number: pr.number ?? 0, title: pr.title!, branch: pr.headRefName! }));
  } catch {
    return [];
  }
}

/** Parse `app=branch,app2=branch2` into a map; malformed pairs are ignored. */
export function parsePicks(raw: string): Map<string, string> {
  const picks = new Map<string, string>();
  for (const pair of raw.split(",")) {
    const eq = pair.indexOf("=");
    if (eq <= 0) continue;
    const app = pair.slice(0, eq).trim();
    const branch = pair.slice(eq + 1).trim();
    if (app && branch) picks.set(app, branch);
  }
  return picks;
}

/** What one app has for the ticket */
export interface AppMatch {
  app: string;
  /** Distinct candidate branches (from branch names and PR head refs) */
  branches: string[];
  prs: PrMatch[];
  /** PR head branches that don't exist on origin (e.g. opened from a fork) */
  unreachable: string[];
}

export function matchApp(app: string, ticket: string, allBranches: string[], prs: PrMatch[]): AppMatch {
  const candidates = new Set(allBranches.filter((b) => matchesTicket(b, ticket)));
  const unreachable: string[] = [];
  for (const pr of prs) {
    if (allBranches.includes(pr.branch)) candidates.add(pr.branch);
    else unreachable.push(pr.branch);
  }
  return { app, branches: [...candidates].sort(), prs, unreachable };
}

/** An app with one branch for the ticket */
export interface ReviewApp {
  app: string;
  branch: string;
  /** The open PR for that branch, if there is one */
  pr: number | undefined;
  /** Already there from a previous run of this review; it stays as it is */
  present: boolean;
}

export interface ReviewPlan {
  matched: ReviewApp[];
  /** More than one candidate, so left out until `--pick` chooses */
  ambiguous: AppMatch[];
  /** Apps with nothing for the ticket */
  none: string[];
  /** `--pick`s that name a branch that isn't one of the app's candidates; ignored */
  rejectedPicks: { app: string; picked: string; candidates: string[] }[];
}

/** Decide which branch each app goes on. `picks` narrows an ambiguous app to the branch the user chose. */
export function planReview(matches: AppMatch[], picks: Map<string, string>, present: Set<string>): ReviewPlan {
  const plan: ReviewPlan = { matched: [], ambiguous: [], none: [], rejectedPicks: [] };
  for (const match of matches) {
    const { app, prs } = match;
    let { branches } = match;
    const picked = picks.get(app);
    if (picked && branches.includes(picked)) branches = [picked];
    else if (picked) plan.rejectedPicks.push({ app, picked, candidates: branches });

    const [branch, ...others] = branches;
    if (branch === undefined) plan.none.push(app);
    else if (others.length > 0) plan.ambiguous.push(match);
    else {
      const pr = prs.find((p) => p.branch === branch)?.number;
      plan.matched.push({ app, branch, pr, present: present.has(app) });
    }
  }
  return plan;
}

/** A review workspace being built, and what it holds so far */
export interface ReviewBuild {
  hub: string;
  path: string;
  /** The workspace was there before this run */
  existed: boolean;
  /** `branches` gains each app as its worktree is made */
  meta: WorkspaceMeta;
  /** Apps whose worktree this run made */
  created: string[];
}

/** Something to tell the user about a worktree that was made */
export type ReviewNote =
  /** The branch is checked out elsewhere, so this worktree is on a new one at the same commit */
  { kind: "branch-taken"; actual: string } | { kind: "fast-forwarded" } | { kind: "diverged" };

/**
 * Add one app's worktree, directly on its matched branch. It's recorded in
 * `build` as soon as it exists, so a later failure still leaves it known.
 */
export async function addReviewApp(
  build: ReviewBuild,
  { app, branch }: ReviewApp,
  b: { git: GitBackend; fs: FileSystemBackend },
  onNote: (note: ReviewNote) => void
): Promise<void> {
  const worktree = resolve(build.path, app);
  const actual = await b.git.worktreeAdd(resolve(getBarePath(build.hub), app), worktree, branch);
  build.meta.branches[app] = actual ?? branch;
  if (actual && actual !== branch) {
    onNote({ kind: "branch-taken", actual });
  } else {
    // A local branch left from an earlier review (or the user's own
    // checkout) isn't moved by fetch; bring it up to the PR's latest.
    const ff = await b.git.fastForwardToOrigin(worktree, branch);
    if (ff === "updated") onNote({ kind: "fast-forwarded" });
    if (ff === "diverged") onNote({ kind: "diverged" });
  }
  build.created.push(app);
  await copyEnvToWorktree(build.hub, app, worktree, b.fs);
}

/**
 * Record what was made, so the workspace stays one `jade review` can add to.
 * With nothing made, a directory this run created goes away again.
 */
export async function saveReview({ path, meta, existed }: ReviewBuild, fs: FileSystemBackend): Promise<void> {
  if (Object.keys(meta.branches).length > 0) await writeWorkspaceMeta(path, meta, fs);
  else if (!existed) await fs.remove(path);
}
