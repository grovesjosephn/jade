// Jade: a jade hub's workspaces and apps, live beside Herdr's spaces and agents.
//
// Each workspace is a card: its apps with branch, changes and drift from
// `jade status --json`, and the agents working in it right now. A card opens
// the workspace as a Herdr space (a root tab plus one tab per app), or goes to it
// when it's already open. Shows as a pane or tab (`tab.new {mod: "jade"}`)
// or a popup (`mod.open {name: "jade"}`).
//
// Props (all optional): hub (a jade hub; default: the one the focused
// terminal is in; `root` is the old name and still works), bin (the jade
// program; default "jade" on PATH).

import { View } from "gpui-kit";
import { InputState } from "gpui-base";
import { exec, run, props, spaces, panes, agents, focused, home, shared, setShared, notify, closeOverlay, pickFolder, window } from "herdr";
import { draw } from "./draw.js";
import {
  inside,
  isUnknownCommand,
  legacyNewWorkspaceArgs,
  newWorkspaceArgs,
  orderWorkspaces,
  placeOf,
  readHubView,
  removeWorkspaceArgs,
  spaceForWorkspace,
  validWorkspaceName,
} from "./model.js";

// Data, not drawing: git state changes outside Herdr too (a commit in an editor).
// One read is ~5 CPU-seconds of git, so rarely; the refresh button is there for now.
const REFRESH_MS = 360000;
const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;

// The last line a jade command printed that says something (clack draws boxes).
function lastWords(text) {
  const lines = (text ?? "").replace(ANSI, "").split("\n").map((l) => l.replace(/^[\s│┌└◇◆●■▲✔✖•-]+/u, "").trim());
  return lines.filter(Boolean).pop() ?? "";
}

export default class Jade extends View {
  init(_props, cx) {
    this.hub = undefined; // undefined: looking; null: not in a jade hub
    this.version = "";
    this.org = null;
    this.reports = []; // jade status --json per workspace, in display order
    this.loading = false;
    this.busy = {}; // action key -> what it's doing
    this.confirmingRemove = null; // the workspace whose delete is waiting for a yes
    this.width = 400;
    this.input = InputState.new({ value: "", placeholder: "new workspace: a branch name" });
    this.input.on("change", (_e, cx) => {
      this.inputError = "";
      cx.notify();
    });
    this.input.on("submit", (_e, cx) => this.addWorkspace(cx));
    this.inputError = "";
    this.readAt = 0;
    this.refresh(cx);
    // A copy keeps its timers while hidden (another stack child, a hidden panel,
    // Herdr on another Space), and one read is ~5 CPU-seconds of git. So the timer
    // only asks for a redraw while the window is on screen, and render reads when
    // the data is old: a copy that isn't shown isn't rendered, so it never reads.
    cx.timer.every(REFRESH_MS, (cx) => {
      if (window()?.visible === false) return;
      cx.notify();
    });
  }

  bin() {
    return props()?.bin || shared("jade.bin") || "jade";
  }

  async jade(args, cwd, timeout = 120000) {
    const r = await exec(this.bin(), args, { cwd: cwd ?? this.hub ?? home(), timeout });
    return { ok: r.code === 0, out: r.stdout ?? "", err: r.stderr ?? "" };
  }

  // Where to look for a hub: the props, the focused terminal, the shown space, the last one used.
  candidates() {
    const ps = panes();
    const shown = spaces().find((s) => s.active);
    return [props()?.hub ?? props()?.root, focused()?.cwd, shown && placeOf(shown, ps), shared("jade.root")].filter(Boolean);
  }

  async findHub() {
    for (const dir of [...new Set(this.candidates())]) {
      try {
        // --root rather than --summary, so a jade older than 0.4 answers too.
        const r = await this.jade(["status", "--root", "--json"], dir, 15000);
        if (!r.ok) continue;
        const view = JSON.parse(r.out);
        const hub = readHubView(view);
        if (hub) return hub;
      } catch {}
    }
    return null;
  }

  refresh(cx, { quiet = false } = {}) {
    if (this.loading) return;
    this.readAt = Date.now();
    this.loading = !quiet;
    // A quiet read changes nothing on screen yet, and render starts quiet reads,
    // where cx.notify() isn't allowed.
    if (!quiet) cx.notify();
    cx.spawn(async (cx) => {
      try {
        const view = await this.findHub();
        if (!view) {
          this.hub = null;
          this.reports = [];
          return;
        }
        if (view.hub !== this.hub) {
          this.hub = view.hub;
          if (shared("jade.root") !== view.hub) setShared("jade.root", view.hub);
        }
        this.version = view.version ?? "";
        this.org = view.orgUrl ?? null;
        const reports = await Promise.all(
          orderWorkspaces(view.workspaces).map(async (name) => {
            const r = await this.jade(["status", name, "--json"], this.hub, 30000).catch(() => null);
            try {
              return r?.ok ? JSON.parse(r.out) : { workspace: name, apps: [], attention: [], failed: lastWords(r?.err || r?.out) };
            } catch {
              return { workspace: name, apps: [], attention: [], failed: "unreadable status" };
            }
          })
        );
        this.reports = reports.map((r) => ({ ...r, path: r.path ?? `${this.hub}/${r.workspace === "main" ? "main" : `workspace/${r.workspace}`}` }));
      } catch (error) {
        if (!quiet) notify({ title: "Jade", body: String(error?.message ?? error), level: "error" });
      } finally {
        this.loading = false;
        cx.notify();
      }
    });
  }

  // Runs a jade command for a button: busy while it runs, a toast when it fails, then a fresh read.
  // `fallback` is the same command spelled for an older jade, tried when this one is an unknown command.
  act(cx, key, label, args, done, fallback) {
    if (this.busy[key]) return;
    this.busy[key] = label;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        let r = await this.jade(args);
        if (fallback && isUnknownCommand(r)) {
          args = fallback;
          r = await this.jade(args);
        }
        if (r.ok) {
          const said = lastWords(r.out);
          if (said) notify({ title: label.replace(/…$/, ""), body: said, level: "success", timeout: 4000 });
          done?.();
        } else {
          notify({ title: `jade ${args[0]} failed`, body: lastWords(r.err || r.out) || "see the terminal", level: "error" });
        }
      } catch (error) {
        notify({ title: `jade ${args[0]} failed`, body: String(error?.message ?? error), level: "error" });
      } finally {
        delete this.busy[key];
        cx.notify();
        this.refresh(cx, { quiet: true });
      }
    });
  }

  closeIfPopup() {
    const overlay = props()?.overlay;
    if (overlay) closeOverlay(overlay);
  }

  // The space named after a workspace, once Herdr lists it (a moment after space.new, at most).
  async madeSpace(name, cx) {
    for (let i = 0; i < 40; i++) {
      const made = spaces().find((s) => s.named && s.name === name && !s.machine);
      if (made) return made;
      await cx.sleep(25);
    }
    return null;
  }

  // A workspace as a Herdr space: a root tab (agents there see every app), then a tab per app.
  // Resolves with the space.
  async openWorkspace(report, cx) {
    const there = spaceForWorkspace({ name: report.workspace, path: report.path }, spaces(), panes());
    this.closeIfPopup();
    if (there) {
      run("space.select", { id: there.id });
      return there;
    }
    run("space.new", { name: report.workspace, folder: report.path, tab: report.workspace });
    const made = await this.madeSpace(report.workspace, cx);
    if (!made) return null;
    for (const app of report.apps ?? []) {
      if (app.present) run("tab.new", { space: made.id, name: app.name, folder: app.path });
    }
    run("tab.select", { index: 1 });
    return made;
  }

  // An app: its tab in the workspace's space (opening the workspace first), else a new tab there.
  async openApp(report, app, cx) {
    if (!app.present) return;
    const space = await this.openWorkspace(report, cx);
    if (!space) return;
    const fresh = spaces().find((s) => s.id === space.id) ?? space;
    const ps = panes();
    const tab = (fresh.tabs ?? []).find((t) => ps.some((p) => p.tab === t.id && inside(p.cwd, app.path)));
    if (tab) run("tab.select", { id: tab.id });
    else run("tab.new", { space: fresh.id, name: app.name, folder: app.path });
  }

  addWorkspace(cx) {
    const name = this.input.value().trim();
    if (!name) return;
    if (!validWorkspaceName(name)) {
      this.inputError = "Letters, digits, . _ - only, and not main.";
      return cx.notify();
    }
    if (this.reports.some((r) => r.workspace === name)) {
      this.inputError = `${name} already exists.`;
      return cx.notify();
    }
    // `jade new` since the verb rename; an older jade only knows `workspace add`.
    this.act(cx, "new", `Creating ${name}…`, newWorkspaceArgs(name), () => this.input.set_value(""), legacyNewWorkspaceArgs(name));
  }

  // Deletes a workspace, then closes the space showing it: its terminals sit in
  // folders that are gone. Only after jade succeeds, so a failed delete keeps them.
  removeWorkspace(cx, report) {
    const name = report.workspace;
    this.act(cx, `remove-${name}`, `Deleting ${name}…`, removeWorkspaceArgs(name), () => {
      if (this.confirmingRemove === name) this.confirmingRemove = null;
      const space = spaceForWorkspace({ name, path: report.path }, spaces(), panes());
      if (space) run("space.close", { id: space.id, confirmed: true });
    });
  }

  chooseHub(cx) {
    cx.spawn(async (cx) => {
      const dir = await pickFolder({ prompt: "Use this hub" });
      if (!dir) return;
      setShared("jade.root", dir);
      this.refresh(cx);
    });
  }

  render(cx) {
    // Shown again after a while (or the timer's redraw): read now. Slack so a tick lands.
    if (Date.now() - this.readAt >= REFRESH_MS - 1000) this.refresh(cx, { quiet: true });
    return draw(this, cx);
  }
}
