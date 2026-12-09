import { defineCommand } from "citty";
import { makeWorkspaceAddCommand } from "./add.ts";
import { listCommand } from "./list.ts";
import { makeWorkspaceNewCommand } from "./new.ts";
import { removeCommand } from "./remove.ts";
import { updateCommand } from "./update.ts";

// The deprecated `workspace add` creates workspaces through the `workspace new` command;
// the registry hands it over because commands don't import each other.
const newCommand = makeWorkspaceNewCommand();

const workspaceCommand = defineCommand({
  meta: {
    name: "workspace",
    description: "Manage workspaces",
  },
  subCommands: {
    new: newCommand,
    add: makeWorkspaceAddCommand(newCommand),
    list: listCommand,
    remove: removeCommand,
    update: updateCommand,
  },
});

export default workspaceCommand;
