/**
 * The one way jade spawns an external program: argv straight to `Bun.spawn`,
 * never through a shell (no `sh -c`, no Bun shell interpreter, no string
 * parsing), with stdin closed so a child can't block waiting on a prompt.
 *
 * git, gh, tmux, Rex and herdr-tui all go through here. `jade exec --shell` is the
 * only place a shell is ever involved, and only when asked for.
 */

export interface ProcessResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface ProcessOptions {
  cwd?: string;
  /** Merged over the parent environment; an `undefined` value removes the variable */
  env?: Record<string, string | undefined>;
}

/**
 * Resolve a program once: an explicit override from the environment, else the
 * first match on PATH, else the bare name (so a missing program still fails
 * with a readable error from the spawn).
 */
export function resolveBin(name: string, overrideEnvVar?: string): string {
  const override = overrideEnvVar ? process.env[overrideEnvVar] : undefined;
  return override || Bun.which(name) || name;
}

/**
 * Run `bin args...` and capture its output. A program that can't be started
 * (missing, not executable) is an ordinary result with exit code 127, like a
 * shell reports it, not a thrown error.
 */
export async function runProcess(bin: string, args: string[], opts: ProcessOptions = {}): Promise<ProcessResult> {
  try {
    const env: Record<string, string | undefined> = { ...process.env, ...opts.env };
    for (const key of Object.keys(env)) if (env[key] === undefined) delete env[key];
    const proc = Bun.spawn([bin, ...args], {
      cwd: opts.cwd ?? process.cwd(),
      env: env as Record<string, string>,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { stdout, stderr, exitCode };
  } catch (error) {
    return {
      stdout: "",
      stderr: `could not run ${bin}: ${error instanceof Error ? error.message : String(error)}`,
      exitCode: 127,
    };
  }
}
