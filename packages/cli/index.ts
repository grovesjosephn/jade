#!/usr/bin/env bun
import { welcomeLogo } from "./src/adapters/welcome.ts";
import { defineCommand, runMain } from "citty";
import init from "./src/commands/init.ts";
import add from "./src/commands/add.ts";
import remove from "./src/commands/remove.ts";
import workspace from "./src/commands/workspace/index.ts";
import { makeWorkspaceNewCommand } from "./src/commands/workspace/new.ts";
import fork from "./src/commands/fork.ts";
import checkout from "./src/commands/checkout.ts";
import status from "./src/commands/status.ts";
import open from "./src/commands/open.ts";
import update from "./src/commands/update.ts";
import skills from "./src/commands/skills/index.ts";
import env from "./src/commands/env/index.ts";
import review from "./src/commands/review.ts";
import exec from "./src/commands/exec.ts";
import doctor from "./src/commands/doctor.ts";
import create from "./src/commands/create.ts";
import publish from "./src/commands/publish.ts";
import importCommand from "./src/commands/import.ts";
import list from "./src/commands/list.ts";
import switchCommand from "./src/commands/switch.ts";
import shell from "./src/commands/shell/index.ts";
import pkg from "./package.json" with { type: "json" };

// `jade new` is `jade workspace new`, registered under both names. (`jade add --new` and
// `jade create` share core/create-app.ts.)

const main = defineCommand({
  meta: {
    name: "jade",
    version: pkg.version,
    description: "Multi-repo hubs of git worktrees: one bare clone per app, a workspace per branch",
  },
  subCommands: {
    init,
    new: makeWorkspaceNewCommand(),
    fork,
    add,
    import: importCommand,
    create,
    publish,
    remove,
    workspace,
    checkout,
    status,
    open,
    update,
    skills,
    env,
    review,
    exec,
    doctor,
    list,
    switch: switchCommand,
    shell,
  },
});

const args = process.argv.slice(2);
const logo = welcomeLogo(args, Boolean(process.stdout.isTTY), process.stdout.columns || 80, process.env);
if (logo) console.log(logo);
runMain(main, { rawArgs: args.length ? args : ["--help"] });