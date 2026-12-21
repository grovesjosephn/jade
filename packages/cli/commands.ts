import { type CommandDef, defineCommand } from "citty";
import pkg from "./package.json" with { type: "json" };
import { lazyCommand } from "./src/runtime/command-tree.ts";

// Every jade command is registered here; index.ts runs it.
// `jade new` is `jade workspace new`, registered under both names. (`jade add --new` and
// `jade create` share core/create-app.ts.)

/** A top-level command: its meta for help and usage, its module imported only when it's used */
const lazy = (meta: { name: string; description: string }, load: () => Promise<{ default: CommandDef<any> }>) =>
  lazyCommand(meta, async () => (await load()).default);

/**
 * The meta of every top-level command, so `jade`, `jade --help` and an
 * unknown command print usage without importing any command (or Effect).
 * Each must match the command's own meta; commands.test.ts checks.
 */
export const commandMeta = {
  init: { name: "init", description: "Initialize a new hub" },
  new: {
    name: "new",
    description: "Create a new workspace (in a hub, or beside the clone or folder of clones you're in)",
  },
  fork: {
    name: "fork",
    description: "Create a workspace from the current branches, and move the uncommitted work into it",
  },
  add: {
    name: "add",
    description:
      "Add a repository: register it in the hub (if new) and, inside a workspace, put it in that workspace too (before a hub: bring a clone, or a URL to clone, into the current workspace)",
  },
  import: {
    name: "import",
    description:
      "Import an existing local clone as an app: bare repo, main/ worktree, and its current branch and uncommitted work in a workspace",
  },
  create: {
    name: "create",
    description: "Create a new, local-only repository as an app (publish it later with `jade publish`)",
  },
  publish: {
    name: "publish",
    description: "Create the remote for a local-only app (from `jade create`) and push it",
  },
  remove: { name: "remove", description: "Remove a repository from the workspace" },
  workspace: { name: "workspace", description: "Manage workspaces" },
  checkout: { name: "checkout", description: "Checkout or create a branch in a specific app" },
  status: {
    name: "status",
    description:
      "Show status. Inside a workspace, reports that workspace's apps, branches and gaps; elsewhere in the hub, lists jade version, the hub, org URL and workspaces; before a hub, names the stage, the home clones and jade's workspaces",
  },
  open: {
    name: "open",
    description:
      "Open a workspace as a dedicated herdr-tui workspace, Rex session or tmux session (labeled with the workspace name), with a root tab/window plus one per app",
  },
  update: { name: "update", description: "Fetch latest and fast-forward the main workspace" },
  skills: { name: "skills", description: "Install agent skills bundled with jade (Cursor, Claude Code, or both)" },
  env: { name: "env", description: "Manage environment files" },
  review: {
    name: "review",
    description:
      "Build workspace/<ticket>/ with only the apps that have a branch or open PR for a ticket, each on its real branch",
  },
  exec: {
    name: "exec",
    description:
      "Run a command in every app of a workspace: jade exec [-g workspace] [--apps a,b] [--parallel] [--shell] -- <command...>",
  },
  doctor: {
    name: "doctor",
    description:
      "Find and fix workspace problems: branch drift, detached HEADs, missing .env files and (with --add-missing) missing worktrees. With --adopt, record a partial workspace's apps as its subset",
  },
  list: { name: "list", description: "List workspaces, and worktrees made outside jade's layout" },
  switch: {
    name: "switch",
    description:
      "Move the shell into a workspace (name, name/app, ^ for main or the home clone, - for the previous one)",
  },
  shell: { name: "shell", description: "Set up shell integration, so 'jade switch' can change your directory" },
};

const m = commandMeta;
export const main = defineCommand({
  meta: {
    name: "jade",
    version: pkg.version,
    description: "Multi-repo hubs of git worktrees: one bare clone per app, a workspace per branch",
  },
  // Loaded when used: `jade status` loads status and the runtime; `jade --version`,
  // `jade --help` and a usage error load neither.
  subCommands: {
    init: lazy(m.init, () => import("./src/commands/init.ts")),
    new: lazyCommand(m.new, async () => (await import("./src/commands/workspace/new.ts")).makeWorkspaceNewCommand()),
    fork: lazy(m.fork, () => import("./src/commands/fork.ts")),
    add: lazy(m.add, () => import("./src/commands/add.ts")),
    import: lazy(m.import, () => import("./src/commands/import.ts")),
    create: lazy(m.create, () => import("./src/commands/create.ts")),
    publish: lazy(m.publish, () => import("./src/commands/publish.ts")),
    remove: lazy(m.remove, () => import("./src/commands/remove.ts")),
    workspace: lazy(m.workspace, () => import("./src/commands/workspace/index.ts")),
    checkout: lazy(m.checkout, () => import("./src/commands/checkout.ts")),
    status: lazy(m.status, () => import("./src/commands/status.ts")),
    open: lazy(m.open, () => import("./src/commands/open.ts")),
    update: lazy(m.update, () => import("./src/commands/update.ts")),
    skills: lazy(m.skills, () => import("./src/commands/skills/index.ts")),
    env: lazy(m.env, () => import("./src/commands/env/index.ts")),
    review: lazy(m.review, () => import("./src/commands/review.ts")),
    exec: lazy(m.exec, () => import("./src/commands/exec.ts")),
    doctor: lazy(m.doctor, () => import("./src/commands/doctor.ts")),
    list: lazy(m.list, () => import("./src/commands/list.ts")),
    switch: lazy(m.switch, () => import("./src/commands/switch.ts")),
    shell: lazy(m.shell, () => import("./src/commands/shell/index.ts")),
  },
});
