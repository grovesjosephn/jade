// What the jade panel shows, worked out from `jade status --json` and Herdr's
// live spaces, panes and agents. No imports: the mod and its tests share it.

/** Status words, most urgent first (Herdr's own order). */
const URGENCY = ["blocked", "done", "working", "idle"];

const trim = (p) => p.replace(/\/+$/, "");
export const inside = (path, dir) => Boolean(path && dir) && (trim(path) === trim(dir) || path.startsWith(trim(dir) + "/"));

export function mostUrgent(statuses) {
  for (const s of URGENCY) if (statuses.includes(s)) return s;
  return null;
}

/** `~/x` for paths under home. */
export const tilde = (path, home) => (home && inside(path, home) ? `~${path.slice(home.replace(/\/+$/, "").length)}` : path);

/** A review workspace's name: a ticket id like JADE-42. */
export const isTicket = (name) => /^[A-Z][A-Z0-9]+-\d+$/.test(name);

/** main first, then feature workspaces by name, then review workspaces. */
export function orderWorkspaces(names) {
  return [...names].sort((a, b) => (b === "main") - (a === "main") || isTicket(a) - isTicket(b) || a.localeCompare(b));
}

/** Where a space is now: its first terminal's live folder, else where it was made. */
export function placeOf(space, paneList) {
  const tabs = new Set((space.tabs ?? []).map((t) => t.id));
  return paneList.find((p) => tabs.has(p.tab) && p.cwd)?.cwd || space.folder || null;
}

/**
 * The Herdr space showing a workspace: one named after it whose terminals are in
 * it, else any whose first terminal is in it. Local spaces only: jade runs here.
 */
export function spaceForWorkspace(workspace, spaceList, paneList) {
  const local = spaceList.filter((s) => !s.machine);
  const at = (s) => placeOf(s, paneList);
  return (
    local.find((s) => s.named && s.name === workspace.name && inside(at(s), workspace.path)) ??
    local.find((s) => inside(at(s), workspace.path)) ??
    null
  );
}

/**
 * The workspace you're working in: the one whose space is shown, else the one
 * holding the focused terminal's folder. null when neither is a workspace.
 */
export function currentWorkspace(reports, shownSpace, focusedCwd, spaceList, paneList) {
  if (shownSpace) {
    const hit = reports.find(
      (r) => spaceForWorkspace({ name: r.workspace, path: r.path }, spaceList, paneList)?.id === shownSpace.id
    );
    if (hit) return hit.workspace;
  }
  return reports.find((r) => inside(focusedCwd, r.path))?.workspace ?? null;
}

/**
 * Whether a card shows its apps and fixes. Only the current workspace starts open;
 * `overrides` (name -> boolean) holds what the user toggled.
 */
export const isExpanded = (name, current, overrides) => overrides[name] ?? name === current;

/**
 * The cards in display order: the current workspace first, on its own, then main,
 * feature workspaces and review workspaces. Each workspace appears once.
 */
export function arrangeCards(reports, current) {
  const rest = reports.filter((r) => r.workspace !== current);
  return {
    current: reports.find((r) => r.workspace === current) ?? null,
    main: rest.filter((r) => r.workspace === "main"),
    features: rest.filter((r) => r.workspace !== "main" && !isTicket(r.workspace)),
    reviews: rest.filter((r) => isTicket(r.workspace)),
  };
}

/** Agents whose pane sits in `dir`, with the pane's folder. */
export function agentsIn(dir, agentList, paneList) {
  const cwd = new Map(paneList.map((p) => [p.pane, p.cwd]));
  return agentList.filter((a) => inside(cwd.get(a.pane), dir));
}

/** One app row: what to draw, from its status entry. */
export function appState(app) {
  if (!app.present) return { kind: "missing", label: "not in this workspace" };
  if (app.error) return { kind: "error", label: app.error };
  if (app.detached) return { kind: "detached", label: "detached HEAD" };
  if (app.drift) return { kind: "drift", label: `expected ${app.expectedBranch}` };
  const t = app.tree ?? { staged: 0, unstaged: 0, untracked: 0, clean: true };
  if (!t.clean) return { kind: "dirty", label: changes(t) };
  return { kind: "clean", label: "" };
}

/**
 * What an app's origin comparison adds to its row, from `jade status --json`:
 * how far a branch is behind and ahead of the default branch (as of jade's
 * last fetch), or an origin that looks like the wrong repository. null when
 * there's nothing to say, which includes output from a jade that predates
 * these fields.
 */
export function originNote(app) {
  if (!app.present || app.error) return null;
  const b = app.base;
  if (b && !b.related) {
    return { kind: "origin", text: "origin?", label: `shares no history with ${b.ref}; origin may be the wrong repository` };
  }
  if (!b && app.published && app.defaultBranch) {
    return {
      kind: "origin",
      text: "origin?",
      label: `origin has no '${app.defaultBranch}' branch as of the last fetch; it may be the wrong repository`,
    };
  }
  if (b && (b.behind > 0 || b.ahead > 0)) {
    const commits = (n) => `${n} commit${n === 1 ? "" : "s"}`;
    const where =
      b.behind > 0 && b.ahead > 0
        ? `${commits(b.behind)} behind and ${b.ahead} ahead of ${b.ref}`
        : b.behind > 0
          ? `${commits(b.behind)} behind ${b.ref}`
          : `${commits(b.ahead)} ahead of ${b.ref}`;
    return {
      kind: "base",
      text: [b.behind > 0 ? `↓${b.behind}` : "", b.ahead > 0 ? `↑${b.ahead}` : ""].filter(Boolean).join(" "),
      label: `${where}, as of the last fetch`,
    };
  }
  return null;
}

/** How many of a workspace's apps are behind their default branch. */
export const behindCount = (report) =>
  (report.apps ?? []).filter((a) => originNote(a)?.kind === "base" && a.base.behind > 0).length;

/** "+1 ~2 ?3": staged, unstaged, untracked; zeros left out. */
export function changes(tree) {
  return [
    tree.staged ? `+${tree.staged}` : "",
    tree.unstaged ? `~${tree.unstaged}` : "",
    tree.untracked ? `?${tree.untracked}` : "",
  ]
    .filter(Boolean)
    .join(" ");
}

/**
 * Problems `jade doctor` can act on. `unpublished` isn't one: it's a fact about
 * an app made with `jade create`, shown as a "local" pill instead. Neither is
 * `behind-default`: a branch that's behind is where work stands, not a fault.
 */
const FACTS = new Set(["unpublished", "behind-default"]);
export const problems = (report) => (report?.attention ?? []).filter((a) => !FACTS.has(a.kind));

/**
 * The app rows a workspace's card lists. main lists none: its card is just a way
 * to open it. Other workspaces list only the apps they hold a worktree of, not
 * every app in the hub.
 */
export const shownApps = (report) => (report.workspace === "main" ? [] : (report.apps ?? []).filter((a) => a.present));

/**
 * Whether a card has anything to fold away. main's card is just a way to open it,
 * unless its status failed or it has something to fix.
 */
export const hasBody = (report) => report.workspace !== "main" || Boolean(report.failed) || problems(report).length > 0;

/**
 * What deleting a workspace with `jade workspace remove` costs, for its
 * confirmation: the worktrees go with their uncommitted changes (it removes them
 * with -f), while branches and their commits stay. The mod closes the
 * workspace's open space afterwards, which ends its terminals.
 */
export function removalWarnings(report, agentCount = 0, spaceOpen = false) {
  const dirty = (report.apps ?? []).filter((a) => a.present && a.tree && !a.tree.clean).map((a) => a.name);
  return [
    dirty.length ? `Uncommitted changes in ${dirty.join(", ")} will be lost.` : "",
    agentCount ? `${agentCount} agent${agentCount === 1 ? " is" : "s are"} running in it.` : "",
    spaceOpen ? "Its open space closes too, ending its terminals." : "",
  ].filter(Boolean);
}

/**
 * The hub summary from `jade status --root --json`, from jade 0.4 (view "hub",
 * hub, workspaces) or earlier (view "root", root, groups). null when it isn't one.
 */
export function readHubView(view) {
  if (!view || (view.view !== "hub" && view.view !== "root")) return null;
  const hub = view.hub ?? view.root;
  if (!hub) return null;
  return { hub, workspaces: view.workspaces ?? view.groups ?? [], version: view.version ?? "", orgUrl: view.orgUrl ?? null };
}

/** Totals for the header line. */
export function summary(reports) {
  const apps = new Set();
  let dirty = 0;
  let needs = 0;
  for (const r of reports) {
    for (const a of r.apps ?? []) {
      apps.add(a.name);
      if (a.present && a.tree && !a.tree.clean) dirty++;
    }
    if (problems(r).length) needs++;
  }
  return { apps: apps.size, workspaces: reports.length, dirty, needs };
}

/** A workspace name `jade new` will take (the same rule as branch-safe folder names). */
export const validWorkspaceName = (name) => /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) && !name.includes("..") && name !== "main";

/** `jade new <name> --all` makes a worktree of every app on branch <name>. */
export const newWorkspaceArgs = (name) => ["new", name, "--all"];

/** The same, spelled for an older jade, which has no `new`. */
export const legacyNewWorkspaceArgs = (name) => ["workspace", "add", name, "--all"];

/**
 * Deleting a workspace, after the panel's own confirmation, which names the apps whose
 * uncommitted changes would be lost. jade refuses dirty worktrees without `--force`;
 * every jade that has `workspace remove` accepts `-f/--force`.
 */
export const removeWorkspaceArgs = (name) => ["workspace", "remove", name, "--force"];

/**
 * Whether a finished jade call failed because the installed jade doesn't know the command
 * (citty's "Unknown command `new`", on stderr, exit 1). That's the cue to retry with the older spelling.
 */
export const isUnknownCommand = (result) => !result?.ok && /unknown command/i.test(`${result?.err ?? ""}\n${result?.out ?? ""}`);
