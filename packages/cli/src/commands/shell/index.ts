import { defineCommand } from "citty";
import { shellInitCommand } from "./init.ts";
import { shellInstallCommand } from "./install.ts";

const shellCommand = defineCommand({
  meta: {
    name: "shell",
    description: "Set up shell integration, so 'jade switch' can change your directory",
  },
  subCommands: {
    init: shellInitCommand,
    install: shellInstallCommand,
  },
});

export default shellCommand;
