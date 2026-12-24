import { defineCommand } from "citty";
import * as Effect from "effect/Effect";
import { requireHub } from "../core/require-hub.ts";
import { CommandFailed } from "../runtime/errors.ts";
import { mapCallError } from "../runtime/instrument.ts";
import { effectCommand, runCommand } from "../runtime/runtime.ts";
import { Files, Git, core } from "../runtime/services.ts";
import { resolve } from "path";
import { intro, outro, spinner } from "../adapters/ui.ts";
import type { GitBackend } from "../adapters/git/backend.ts";
import type { FileSystemBackend } from "../adapters/fs-backend.ts";
import { hubArgs } from "../core/hub.ts";
import { findUnmanagedCheckout, isDirectCheckout } from "../core/hub-scan.ts";
import { isSafeGitOperand } from "../core/names.ts";
import { withWork } from "../runtime/run-context.ts";

export interface CheckoutArgs {
  branch: string;
  app?: string;
  create?: boolean;
  hub?: unknown;
  workspace?: unknown;
}

const checkoutEffect = Effect.fn("jade.checkout")(function* (args: CheckoutArgs) {
  const hub = yield* requireHub(args);
  const files = yield* Files;
  const git = yield* Git;

  const { branch, app } = args;
  if (!isSafeGitOperand(branch)) {
    return yield* new CommandFailed({ message: `'${branch}' isn't a usable branch name` });
  }
  const create = Boolean(args.create);

  let targetPath: string;
  let targetDescription: string;

  if (app) {
    targetPath = resolve(process.cwd(), app);
    targetDescription = `app '${app}'`;

    if (!(yield* files.pathExists(targetPath))) {
      return yield* new CommandFailed({ message: `App '${app}' not found in current directory` });
    }
    // In a checkout jade didn't make, a directory named like an app is just source:
    // git run in it would switch the whole checkout.
    const checkout = yield* core("findUnmanagedCheckout", (b) => findUnmanagedCheckout(hub, process.cwd(), b.fs));
    if (checkout && !(yield* core("isDirectCheckout", (b) => isDirectCheckout(targetPath, b.fs)))) {
      return yield* new CommandFailed({
        message: `App '${app}' not found here: ${checkout} is a Git checkout, not a workspace. Drop --app to switch its branch.`,
      });
    }
  } else {
    targetPath = process.cwd();
    targetDescription = "current directory";
  }

  const s = spinner();
  s.start(`${create ? "Creating and checking out" : "Checking out"} branch '${branch}' in ${targetDescription}`);

  yield* git.checkout(targetPath, branch, create).pipe(
    withWork({ app }),
    mapCallError((error) => {
      s.stop(`Failed`);
      return new CommandFailed({ message: `Failed to checkout branch: ${error}` });
    })
  );
  s.stop(`${create ? "Created and checked out" : "Checked out"} branch '${branch}'`);
  outro(`Done`);
});

export function makeCheckoutCommand(git?: GitBackend, fs?: FileSystemBackend) {
  return effectCommand(
    defineCommand({
      meta: {
        name: "checkout",
        description: "Checkout or create a branch in a specific app",
      },
      args: {
        branch: {
          type: "positional",
          description: "Branch name",
          required: true,
        },
        app: {
          type: "string",
          description: "App name (if checking out in a specific app)",
        },
        create: {
          type: "boolean",
          alias: "c",
          description: "Create a new branch",
          default: false,
        },
        ...hubArgs,
      },
      async run({ args }) {
        intro(`Checkout`);
        await runCommand(
          checkoutEffect({
            ...args,
            branch: args.branch as string,
            app: args.app as string | undefined,
            create: args.create as boolean,
          }),
          { name: "checkout", backends: { git, fs } }
        );
      },
    })
  );
}

export default makeCheckoutCommand();
