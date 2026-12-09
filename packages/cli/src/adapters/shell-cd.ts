import { writeFileSync } from "fs";

/**
 * The cd protocol. A program can't change its parent shell's directory, so the
 * shell wrapper from `jade shell init` points this variable at a temp file,
 * runs the real binary, and after it exits `cd`s to the path written there.
 * Any command that wants the shell to end up somewhere else (`switch` now,
 * `new` and `fork` later) calls `requestCd`.
 */
export const CD_FILE_ENV = "JADE_CD_FILE";

export interface RequestCdOptions {
  env?: Record<string, string | undefined>;
  /** stdout, for the path when there is no wrapper */
  out?: (line: string) => void;
  /** stderr, for the hint when there is no wrapper */
  err?: (line: string) => void;
}

/**
 * Ask the shell to cd to `path`.
 *
 * With the wrapper (JADE_CD_FILE set) the path goes into that file and
 * nothing is printed, because the wrapper does the move. Without it the path
 * is printed on stdout, so `cd "$(jade switch x)"` works, and a hint to
 * install the wrapper goes to stderr, keeping stdout to the path alone.
 *
 * Returns which of the two happened.
 */
export function requestCd(path: string, opts: RequestCdOptions = {}): "file" | "printed" {
  const env = opts.env ?? process.env;
  const file = env[CD_FILE_ENV];
  if (file) {
    writeFileSync(file, `${path}\n`);
    return "file";
  }
  (opts.out ?? ((l) => console.log(l)))(path);
  (opts.err ?? ((l) => process.stderr.write(`${l}\n`)))(
    "hint  jade can't change your shell's directory by itself; run 'jade shell install' to set up the wrapper"
  );
  return "printed";
}
