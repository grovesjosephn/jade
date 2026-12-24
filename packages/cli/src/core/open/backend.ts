/**
 * What `jade open` needs from the program it opens a workspace in. There is
 * one module per program beside this file; `pickBackend` in commands/open.ts
 * chooses between them, and the command does all the printing.
 *
 * `open` and `show` throw when the program can't be driven.
 */
export interface OpenBackend {
  /** What the messages call it: "Opening 'x' in <name>", "Failed to drive <name>" */
  readonly name: string;
  /** What it calls an opened workspace, e.g. "tmux session" */
  readonly session: string;
  /** What it calls one app's place in it: "window" or "tab" */
  readonly tab: string;
  /** A thrown error as the end of "Failed to drive <name>: " */
  readonly errorText: (error: unknown) => string;
  /**
   * Find the session labeled with the workspace's name, or create one with a
   * root tab at the workspace directory and a tab per app. An existing session
   * is reused as it is, so running `jade open` again makes no duplicates.
   */
  open(target: OpenTarget): Promise<Opened>;
  /** Bring an opened session into view, as far as this program can from here */
  show(target: OpenTarget, session: Session): Promise<Shown>;
}

export interface OpenTarget {
  /** The workspace's name, which is also the session's label */
  workspace: string;
  path: string;
  /** The apps present in the workspace, in tab order */
  apps: string[];
}

export interface Session {
  /** False when `open` just created it */
  existed: boolean;
  id: string;
  /** The root tab of a session just created, for backends that focus it by id */
  rootTabId?: string | null;
}

/** `ok: false`: the program ran, but made no session */
type Opened = ({ ok: true } & Session) | { ok: false; reason: string };

type Shown =
  | {
      inView: true;
      /** What happened to a session that existed: "<verb> existing 'x' ..." */
      verb: string;
      /** Set when showing it means giving it this terminal, until it resolves with the client's exit code */
      attach?: (signal: AbortSignal) => Promise<number>;
    }
  | {
      inView: false;
      /** How the person gets to it themselves */
      hint: string;
      /** Why jade couldn't take them there, when it tried */
      warning?: string;
    };
