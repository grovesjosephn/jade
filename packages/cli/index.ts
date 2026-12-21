#!/usr/bin/env bun
import { runMain } from "citty";
import { main } from "./commands.ts";

// Every command runs inside the Effect runtime (src/runtime/): root span, metrics,
// structured logs when JADE_LOG_LEVEL is set, Ctrl-C cancelling its child processes.
// Commands are imported only when used (commands.ts), so help and --version stay cheap.
async function start(args: string[]) {
  // Only bare `jade`, and root help in a terminal, show the logo, so only they load the artwork.
  if (args.length === 0 || (process.stdout.isTTY && args.length === 1 && /^(-h|--help)$/.test(args[0]!))) {
    const { welcomeLogo } = await import("./src/adapters/welcome.ts");
    const logo = welcomeLogo(args, Boolean(process.stdout.isTTY), process.stdout.columns || 80, process.env);
    if (logo) console.log(logo);
  }
  await runMain(main, { rawArgs: args.length ? args : ["--help"] });
}

void start(process.argv.slice(2));
