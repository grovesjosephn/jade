import { defineDiagnostics, type Diagnostic } from "nostics";

/**
 * jade's refusals as diagnostics (https://nostics.dev): each has a stable code,
 * a `why` (what's wrong) and, where there is one, a `fix` (what to do about
 * it). Agents and scripts can match on the code instead of the wording.
 *
 * There are no reporters: calling a code only builds the diagnostic. Core
 * returns it, and the command prints it through adapters/ui.ts, so plain and
 * JSON output keep working.
 *
 * Codes are never reused or renumbered. Add new ones at the end.
 */

type Repo = { name: string; path: string };

export const diagnostics = defineDiagnostics({
  codes: {
    /** A fresh `git init`: a branch name, but no commit for a worktree to start from */
    JADE_E001: {
      why: (p: { repos: Repo[] }) =>
        `${p.repos.map((r) => r.name).join(", ")} ${p.repos.length === 1 ? "has" : "have"} no commits yet, ` +
        `so there's nothing to branch from (a workspace's worktrees each start from a commit).`,
      fix: (p: { repos: Repo[] }) =>
        `Make a first commit, then run this again. For example:\n` +
        p.repos.map((r) => `  git -C ${r.path} commit --allow-empty -m "Initial commit"`).join("\n"),
    },
    /** A merge, rebase, cherry-pick, revert or bisect is under way in a checkout to fork */
    JADE_E002: {
      why: (p: { app: string; operation: string; path: string }) => `${p.app}: ${p.operation} is in progress in ${p.path}`,
      fix: "Finish or abort it first.",
    },
    /** The fork's branch name is already taken in a repo */
    JADE_E003: {
      why: (p: { app: string; branch: string }) => `${p.app}: branch '${p.branch}' already exists`,
      fix: "Pick another name.",
    },
    /** git couldn't read a checkout's state */
    JADE_E004: {
      why: (p: { app: string; path: string; error: string }) => `${p.app}: can't read ${p.path} (${p.error})`,
    },
  },
});

export type JadeDiagnostic = Diagnostic<unknown>;

/** The diagnostic as one message, for results that still carry a `reason` string */
export function reasonOf(d: JadeDiagnostic): string {
  return d.fix ? `${d.message}\n  ${d.fix.replaceAll("\n", "\n  ")}` : d.message;
}
