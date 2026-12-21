/**
 * A child that owns the terminal (`jade exec`, `tmux attach-session`): jade
 * waits for it the way a shell waits for a foreground job. Ctrl-C reaches the
 * child directly (same process group), so jade only notes it and lets the child
 * decide; SIGTERM is sent to jade alone, so it's passed on. Either way the
 * handlers are removed and the child is gone before the program moves on.
 */
import * as Effect from "effect/Effect";

/** How long a child gets after SIGTERM before SIGKILL */
const KILL_AFTER_MS = 5000;

export type ForegroundSignal = "SIGINT" | "SIGTERM";

const SIGNAL_EXIT_CODE: Record<ForegroundSignal, number> = { SIGINT: 130, SIGTERM: 143 };

interface ForegroundSignals {
  /** Aborts when the children should be stopped */
  readonly signal: AbortSignal;
  /** The signal jade received while this was open, if any */
  received(): ForegroundSignal | undefined;
}

/**
 * Hold jade's SIGINT/SIGTERM handlers for as long as the scope is open. A second
 * Ctrl-C stops the children with `secondInterrupt: "stop"` (captured runs);
 * with "wait" it is left to the child, which has the terminal.
 */
export const foregroundSignals = (options: { secondInterrupt: "wait" | "stop" }) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const controller = new AbortController();
      let received: ForegroundSignal | undefined;
      const onInt = () => {
        if (received && options.secondInterrupt === "stop") controller.abort();
        received ??= "SIGINT";
      };
      const onTerm = () => {
        received = "SIGTERM";
        controller.abort();
      };
      process.on("SIGINT", onInt);
      process.on("SIGTERM", onTerm);
      return {
        signal: controller.signal,
        received: () => received,
        dispose: () => {
          process.off("SIGINT", onInt);
          process.off("SIGTERM", onTerm);
        },
      };
    }),
    (signals) => Effect.sync(signals.dispose)
  );

/**
 * Run a Promise that owns a child process. `start` gets an AbortSignal that
 * fires when the program is interrupted or `stop` aborts; interruption waits
 * for the Promise to settle, so no child is left behind.
 */
export function runChild<A>(start: (signal: AbortSignal) => Promise<A>, stop: AbortSignal): Effect.Effect<A> {
  return Effect.callback<A>((resume, interrupted) => {
    const running = (async () => start(AbortSignal.any([interrupted, stop])))();
    running.then(
      (value) => resume(Effect.succeed(value)),
      (error) => resume(Effect.die(error))
    );
    return Effect.promise(() => running.then(() => {}, () => {}));
  });
}

/**
 * End jade by the signal that stopped its child, once cleanup is done. A calling
 * shell script stops its loop only if the command died of the signal; exiting
 * 130 would let it carry on.
 */
export async function endBySignal(signal: ForegroundSignal): Promise<void> {
  await Promise.all(
    [process.stdout, process.stderr].map((out) => new Promise<void>((done) => out.write("", () => done())))
  );
  process.kill(process.pid, signal);
  // Only reached if something else handles the signal (an embedding host).
  process.exitCode = SIGNAL_EXIT_CODE[signal];
}

/** Stop `proc` when `signal` aborts: SIGTERM, then SIGKILL if it's still running */
export function killOnAbort(
  proc: { kill(signal?: NodeJS.Signals): void; exited: Promise<number> },
  signal: AbortSignal | undefined
): void {
  if (!signal) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    proc.kill("SIGTERM");
    timer = setTimeout(() => proc.kill("SIGKILL"), KILL_AFTER_MS);
  };
  if (signal.aborted) stop();
  else signal.addEventListener("abort", stop, { once: true });
  void proc.exited.finally(() => {
    signal.removeEventListener("abort", stop);
    clearTimeout(timer);
  });
}
