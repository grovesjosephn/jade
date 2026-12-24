import { redactUrls } from "../core/redact.ts";
import { type ExpectedExit, resolveBin, runProcess } from "./process.ts";

export interface GitProcessResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

interface GitRunOptions {
  cwd?: string;
  nothrow?: boolean;
  /**
   * The repo at `cwd` came from somewhere jade doesn't control (an import
   * source). Its own .git/config can name programs git would run (fsmonitor,
   * hooks), so override those, and don't let git write to it.
   */
  untrusted?: boolean;
  /** Non-zero exits that are answers (process.ts); a call without `nothrow` still throws on them */
  expected?: ExpectedExit;
}

/**
 * Injectable git subprocess runner. adapters/git.ts and adapters/git-import.ts
 * call it — it gives them one place to invoke `git` (argv only, no shell) and
 * one typed failure shape.
 */
export interface GitProcessRunner {
  run(args: string[], opts?: GitRunOptions): Promise<GitProcessResult>;
}

/**
 * Environment for every git call: never prompt on the terminal (the child has
 * no usable stdin, so a prompt would hang), and English messages so the text
 * jade matches on ("not fully merged", "already up to date") doesn't change
 * with the user's language. Only the message locale is set: hooks and filters
 * that git starts inherit this environment, so character encoding must stay as
 * the user has it. LC_ALL would override LC_MESSAGES, so it is removed.
 */
const GIT_ENV = { GIT_TERMINAL_PROMPT: "0", LC_MESSAGES: "C", LC_ALL: undefined };

/**
 * Config overrides for a repo jade didn't create. `-c` beats the repo's own
 * config, so these can't be undone from inside it. They cover fsmonitor and
 * hooks only. Filter drivers (`filter.*`) and textconv/external diff can't be
 * named up front, so a repo that defines them can still make git run a program
 * during status, hash-object or stash: a known gap.
 */
const UNTRUSTED_CONFIG = ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null"];

/**
 * Structured failure from a git subprocess invocation — carries the exact
 * command/cwd/exitCode/stderr instead of a raw shell error string.
 */
export class GitError extends Error {
  readonly command: string[];
  readonly cwd?: string;
  readonly exitCode: number;
  readonly stderr: string;

  constructor(command: string[], cwd: string | undefined, exitCode: number, stderr: string) {
    super(redactUrls(`git ${command.join(" ")} failed (${exitCode}): ${stderr.trim()}`));
    this.name = "GitError";
    this.command = command;
    this.cwd = cwd;
    this.exitCode = exitCode;
    this.stderr = stderr;
  }
}

/**
 * Real git process runner — the only place that spawns `git`. `JADE_GIT_BIN`
 * pins the executable; otherwise it's resolved from PATH.
 */
export const realGitProcessRunner: GitProcessRunner = {
  async run(args, opts) {
    const fullArgs = opts?.untrusted ? [...UNTRUSTED_CONFIG, ...args] : args;
    const result = await runProcess(resolveBin("git", "JADE_GIT_BIN"), fullArgs, {
      cwd: opts?.cwd,
      env: opts?.untrusted ? { ...GIT_ENV, GIT_OPTIONAL_LOCKS: "0" } : GIT_ENV,
      expected: opts?.expected,
    });
    const { stdout, stderr } = result;

    if (!opts?.nothrow && result.exitCode !== 0) {
      throw new GitError(args, opts?.cwd, result.exitCode, stderr);
    }

    return { stdout, stderr, exitCode: result.exitCode };
  },
};
