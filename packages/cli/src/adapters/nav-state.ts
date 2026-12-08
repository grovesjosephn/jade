import { mkdirSync, readFileSync, renameSync, writeFileSync } from "fs";
import { homedir } from "os";
import { dirname, join } from "path";

/**
 * Where `jade switch -` finds the target you came from.
 *
 * It's a small JSON file in the user's state directory, keyed by scope (the
 * hub's path today; a repo's path before there is a hub). Why a file and not
 * the alternatives:
 * - not the hub's own files: jade.json is meant to be committed and shared,
 *   and "where I was a moment ago" is personal;
 * - not an env var kept by the shell wrapper: it would only work with the
 *   wrapper installed, would be lost with each new terminal, and a variable
 *   can't tell two hubs apart;
 * - one file, keyed by scope, so every stage of the journey uses the same
 *   mechanism and nothing is written next to anyone's code.
 *
 * Everything here is best effort: a missing or unwritable state file makes
 * `switch -` say there's no previous target; it never fails a switch.
 */
export interface NavigationState {
  getPrevious(scope: string): string | null;
  setPrevious(scope: string, target: string): void;
}

/** `$JADE_STATE_DIR`, else `$XDG_STATE_HOME/jade`, else `~/.local/state/jade` */
export function defaultStatePath(env: Record<string, string | undefined> = process.env, home: string = homedir()): string {
  const dir = env.JADE_STATE_DIR || join(env.XDG_STATE_HOME || join(home, ".local", "state"), "jade");
  return join(dir, "navigation.json");
}

type StateFile = Record<string, { previous?: string } | undefined>;

function read(file: string): StateFile {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as StateFile) : {};
  } catch {
    return {};
  }
}

export function createFileNavigationState(file: string = defaultStatePath()): NavigationState {
  return {
    getPrevious(scope) {
      const previous = read(file)[scope]?.previous;
      return typeof previous === "string" && previous ? previous : null;
    },
    setPrevious(scope, target) {
      try {
        const state = read(file);
        state[scope] = { ...state[scope], previous: target };
        mkdirSync(dirname(file), { recursive: true });
        const tmp = `${file}.${process.pid}.tmp`;
        writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`);
        renameSync(tmp, file);
      } catch {
        // best effort, see above
      }
    },
  };
}

export const realNavigationState: NavigationState = {
  getPrevious: (scope) => createFileNavigationState().getPrevious(scope),
  setPrevious: (scope, target) => createFileNavigationState().setPrevious(scope, target),
};
