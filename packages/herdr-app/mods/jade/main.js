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

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, Scrollbar } from "gpui-base";
import { exec, run, props, theme, spaces, panes, agents, focused, home, shared, setShared, notify, closeOverlay, pickFolder, window } from "herdr";
import {
  agentsIn,
  appState,
  arrangeCards,
  behindCount,
  currentWorkspace,
  hasBody,
  isExpanded,
  inside,
  isTicket,
  isUnknownCommand,
  legacyNewWorkspaceArgs,
  mostUrgent,
  newWorkspaceArgs,
  orderWorkspaces,
  placeOf,
  readHubView,
  originNote,
  problems,
  removalWarnings,
  removeWorkspaceArgs,
  spaceForWorkspace,
  shownApps,
  summary,
  tilde,
  validWorkspaceName,
} from "./model.js";

const ICON = (name) => `mods/jade/icons/${name}.svg`;
// Data, not drawing: git state changes outside Herdr too (a commit in an editor).
// One read is ~5 CPU-seconds of git, so rarely; the refresh button is there for now.
const REFRESH_MS = 360000;
const PAD = 12;
const GAP = 10;
const MIN_CARD = 380;
const POPUP_LIST_MAX = 620;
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
    this.expanded = {}; // workspace -> true/false once the user toggles its card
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

  // ---- drawing ----

  button(id, icon, label, action, { primary = false, danger = false, busy = null, tip = null } = {}) {
    const t = theme();
    return h_flex()
      .id(id)
      .flex_none()
      .h(26)
      .px(label ? 9 : 0)
      .when(!label, (el) => el.w(26).justify_center())
      .gap(6)
      .items_center()
      .rounded(7)
      .text_size(12)
      .cursor_pointer()
      .when(primary && !danger, (el) => el.bg(t.solid).text_color(t.solid_foreground).hover((s) => s.opacity(0.9)))
      .when(danger, (el) => el.bg(t.blocked).text_color("#ffffff").hover((s) => s.opacity(0.9)))
      .when(!primary && !danger, (el) => el.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
      .when(Boolean(tip), (el) => el.tooltip(tip))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => {
        cx.stop_propagation();
        if (!busy) action(cx);
      })
      .when(Boolean(busy || icon), (el) => el.child(busy ? svg(ICON("spinner")).size(13).spin(900) : svg(ICON(icon)).size(13)))
      .when(Boolean(label), (el) => el.child(busy ?? label));
  }

  // One agent status, drawn the way Herdr's agents list draws it.
  statusMark(status, t, size = 12) {
    if (status === "working") return svg(ICON("spinner")).size(size).flex_none().text_color(t.working).spin(900);
    if (status === "blocked")
      return div()
        .flex_none()
        .px(6)
        .h(18)
        .rounded(5)
        .bg(t.blocked + "26")
        .text_size(10.5)
        .font_semibold()
        .text_color(t.blocked)
        .flex()
        .items_center()
        .loop("opacity", { from: 0.55, to: 1, period: 1400 })
        .child("Needs you");
    if (status === "done") return div().size(7).mx(2).flex_none().rounded_full().bg(t.done);
    if (status === "idle") return div().size(7).mx(2).flex_none().rounded_full().border(1.5).border_color(t.idle ?? t.dim);
    return null;
  }

  pill(text, fg, bg) {
    return div().flex_none().px(6).h(17).rounded(5).bg(bg).text_size(10.5).font_medium().text_color(fg).flex().items_center().child(text);
  }

  appRow(report, app, i, ctx) {
    const { t, ps, ags } = ctx;
    const state = appState(app);
    const origin = originNote(app);
    const here = app.present ? agentsIn(app.path, ags, ps) : [];
    const status = mostUrgent(here.map((a) => a.status));
    const warn = state.kind === "drift" || state.kind === "detached" || state.kind === "error";
    const glyph = {
      clean: svg(ICON("check")).size(11).text_color(t.dim),
      dirty: div().size(6).rounded_full().bg(t.ansi3),
      drift: svg(ICON("alert")).size(11).text_color(t.blocked),
      detached: svg(ICON("alert")).size(11).text_color(t.blocked),
      error: svg(ICON("alert")).size(11).text_color(t.blocked),
      missing: div().size(6).rounded_full().border(1.5).border_color(t.dim),
    }[state.kind];
    const narrow = this.width < 330;
    return h_flex()
      .id(`app-${report.workspace}-${i}`)
      .h(28)
      .px(10)
      .mx(4)
      .gap(8)
      .items_center()
      .rounded(6)
      .text_size(12.5)
      .when(app.present, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => cx.spawn(async (cx) => this.openApp(report, app, cx))))
      .when(Boolean(state.label), (el) => el.tooltip(state.label))
      .child(h_flex().w(12).flex_none().justify_center().child(glyph))
      .child(div().flex_1().min_w(0).truncate().text_color(app.present ? t.foreground : t.dim).child(app.name))
      .when(state.kind === "dirty", (el) => el.child(div().flex_none().text_size(11).text_color(t.ansi3).child(state.label)))
      .when(app.present && app.published === false, (el) => el.child(this.pill("local", t.muted, t.raised)))
      .when(origin?.kind === "base", (el) => el.child(div().flex_none().text_size(11).text_color(t.ansi3).child(origin.text).tooltip(origin.label)))
      .when(origin?.kind === "origin", (el) => el.child(this.pill(origin.text, t.blocked, t.blocked + "22").tooltip(origin.label)))
      .when(Boolean(status), (el) => el.child(this.statusMark(status, t, 11)))
      .child(
        h_flex()
          .flex_none()
          .max_w(narrow ? 110 : 170)
          .gap(4)
          .items_center()
          .text_size(11.5)
          .text_color(warn ? t.blocked : t.dim)
          .when(app.present && !narrow, (el) => el.child(svg(ICON("branch")).size(10).flex_none()))
          .child(div().min_w(0).truncate().child(app.present ? (app.branch ?? "—") : "missing"))
      );
  }

  // A small heading over a run of cards; full width, so it starts its own line.
  section(t, label, count) {
    return h_flex()
      .w_full()
      .pt(6)
      .px(2)
      .gap(6)
      .items_baseline()
      .child(div().text_size(11).font_semibold().text_color(t.muted).child(label))
      .child(div().text_size(11).text_color(t.dim).child(String(count)));
  }

  card(report, ctx) {
    const { t, ps, ags, shownSpace } = ctx;
    const target = { name: report.workspace, path: report.path };
    const isMain = report.workspace === "main";
    const space = spaceForWorkspace(target, ctx.spaceList, ps);
    const here = agentsIn(report.path, ags, ps);
    const status = mostUrgent(here.map((a) => a.status));
    const fixes = problems(report);
    const shown = Boolean(space && shownSpace && space.id === shownSpace.id);
    const foldable = hasBody(report);
    const open = !foldable || isExpanded(report.workspace, ctx.current, this.expanded);
    const review = isTicket(report.workspace);
    const fixKey = `fix-${report.workspace}`;
    const removeKey = `remove-${report.workspace}`;
    const confirming = !isMain && this.confirmingRemove === report.workspace;
    const apps = shownApps(report);
    const total = (report.apps ?? []).length;
    const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
    const behind = isMain ? behindCount(report) : 0;
    const meta = [
      isMain ? `default branch of ${plural(total, "app")}` : plural(apps.length, "app"),
      behind ? `${behind} behind origin` : "",
      here.length ? plural(here.length, "agent") : "",
      shown ? "shown" : space ? "open" : "not open",
    ].filter(Boolean).join("  ·  ");
    // One dot for the workspace's state: an agent's status first, else open or not.
    const dot = this.statusMark(status, t, 11) ?? div().size(7).mx(2).flex_none().rounded_full()
      .when(Boolean(space), (el) => el.bg(t.accent))
      .when(!space, (el) => el.border(1.5).border_color(t.dim));
    return v_flex()
      .id(`card-${report.workspace}`)
      // Sized by the row, not by a measured width: the measure isn't in the units the drawing is zoomed by.
      .flex_grow(1)
      .flex_shrink(1)
      .flex_basis(MIN_CARD)
      .min_w(0)
      .rounded(10)
      .overflow_hidden()
      .border(1)
      .border_color(shown ? t.accent : t.border)
      .bg(t.surface)
      .child(
        h_flex()
          .id(`head-${report.workspace}`)
          // Inset and rounded to sit inside the card's corners: the card doesn't clip its hover.
          .m(3)
          .rounded(7)
          .pl(9)
          .pr(5)
          .py(6)
          .gap(10)
          .items_center()
          .cursor_pointer()
          .hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => cx.spawn(async (cx) => this.openWorkspace(report, cx)))
          .child(h_flex().w(16).flex_none().justify_center().child(dot))
          .child(
            v_flex()
              .flex_1()
              .min_w(0)
              .gap(1)
              .child(
                h_flex()
                  .gap(6)
                  .items_center()
                  .child(div().min_w(0).truncate().text_size(13.5).font_semibold().text_color(t.foreground).child(report.workspace))
                  .when(review, (el) => el.child(this.pill("review", t.accent, t.accent + "22")))
                  // A folded card hides its fix row, so say there's something in it.
                  .when(!open && fixes.length > 0, (el) => el.child(this.pill(`${fixes.length} to fix`, t.blocked, t.blocked + "26")))
              )
              .child(div().truncate().text_size(11.5).text_color(t.dim).child(meta))
          )
          .when(foldable, (el) =>
            el.child(
              this.button(
                `fold-${report.workspace}`,
                open ? "chevron-up" : "chevron-down",
                "",
                (cx) => {
                  this.expanded[report.workspace] = !open;
                  cx.notify();
                },
                { tip: open ? "Collapse" : "Show its apps" }
              )
            )
          )
          .when(!shown, (el) =>
            el.child(
              this.button(`open-${report.workspace}`, space ? "chevron" : "open", space ? "Go" : "Open", (cx) => cx.spawn(async (cx) => this.openWorkspace(report, cx)), {
                tip: space ? `Go to the ${space.name} space` : "Open as a space: a root tab and one per app",
              })
            )
          )
          .when(!isMain, (el) =>
            el.child(
              this.button(
                `ask-remove-${report.workspace}`,
                "trash",
                "",
                (cx) => {
                  this.confirmingRemove = confirming ? null : report.workspace;
                  cx.notify();
                },
                { tip: "Delete this workspace…" }
              )
            )
          )
      )
      .when(open && Boolean(report.failed), (el) => el.child(div().px(12).pb(10).text_size(12).text_color(t.blocked).child(report.failed)))
      .when(open && !report.failed && !isMain && apps.length === 0, (el) =>
        el.child(div().px(12).py(8).border_t(1).border_color(t.border).text_size(12).text_color(t.dim).child("No apps yet: jade add <repo>, or jade create <name> for a new one."))
      )
      .when(open && apps.length > 0, (el) =>
        el.child(
          v_flex()
            .pt(3)
            .pb(4)
            .border_t(1)
            .border_color(t.border)
            .children(apps.map((app, i) => this.appRow(report, app, i, ctx)))
        )
      )
      .when(open && fixes.length > 0, (el) =>
        el.child(
          h_flex()
            .px(12)
            .py(7)
            .gap(8)
            .items_center()
            .border_t(1)
            .border_color(t.border)
            .bg(t.ansi3 + "12")
            .child(svg(ICON("alert")).size(12).flex_none().text_color(t.ansi3))
            .child(
              div()
                .flex_1()
                .min_w(0)
                .truncate()
                .text_size(12)
                .text_color(t.muted)
                .tooltip(fixes.map((f) => `${f.app}: ${f.message}  →  ${f.fix}`).join("\n"))
                .child(fixes.length === 1 ? `${fixes[0].app}: ${fixes[0].message}` : `${fixes.length} things to fix`)
            )
            .child(
              this.button(fixKey, "wrench", "Fix", (cx) => this.act(cx, fixKey, "Fixing…", ["doctor", report.workspace]), {
                busy: this.busy[fixKey] ?? null,
                tip: "jade doctor: fixes drift, detached HEADs and missing .env files",
              })
            )
        )
      )
      .when(confirming, (el) => el.child(this.removeConfirm(report, here.length, Boolean(space), removeKey, t)));
  }

  // The yes-or-no under a card before `jade workspace remove` runs.
  removeConfirm(report, agentCount, spaceOpen, key, t) {
    const name = report.workspace;
    const warnings = removalWarnings(report, agentCount, spaceOpen);
    return v_flex()
      .px(12)
      .py(8)
      .gap(6)
      .border_t(1)
      .border_color(t.border)
      .bg(t.blocked + "12")
      .child(
        div()
          .text_size(12)
          .text_color(t.foreground)
          .child(`Delete ${name}? This removes workspace/${name}/ and its worktrees. The ${name} branches stay.`)
      )
      .children(warnings.map((w) => div().text_size(12).font_medium().text_color(t.blocked).child(w)))
      .child(
        h_flex()
          .gap(6)
          .justify_end()
          .child(
            this.button(`cancel-remove-${name}`, null, "Cancel", (cx) => {
              this.confirmingRemove = null;
              cx.notify();
            })
          )
          .child(
            this.button(`remove-${name}`, "trash", "Delete", (cx) => this.removeWorkspace(cx, report), {
              danger: true,
              busy: this.busy[key] ?? null,
              tip: `jade workspace remove ${name}`,
            })
          )
      );
  }

  header(t) {
    const s = summary(this.reports);
    const stat = (n, word, color) =>
      h_flex()
        .flex_none()
        .gap(4)
        .items_baseline()
        .child(div().text_size(13).font_semibold().text_color(n && color ? color : t.foreground).child(String(n)))
        .child(div().text_size(11.5).text_color(t.dim).child(word));
    return v_flex()
      .gap(10)
      .px(16)
      .pt(14)
      .pb(12)
      .border_b(1)
      .border_color(t.border)
      .bg(t.chrome)
      .child(
        h_flex()
          .gap(10)
          .items_center()
          .child(
            div()
              .size(28)
              .flex_none()
              .rounded(8)
              .bg(t.accent + "22")
              .flex()
              .items_center()
              .justify_center()
              .child(svg(ICON("jade")).size(16).text_color(t.accent))
          )
          .child(
            v_flex()
              .flex_1()
              .min_w(0)
              .child(h_flex().min_w(0).overflow_hidden().gap(6).items_baseline().child(div().text_size(15).font_semibold().text_color(t.foreground).child("jade")).when(Boolean(this.version), (el) => el.child(div().text_size(11).text_color(t.dim).child(`v${this.version}`))))
              .child(div().truncate().text_size(11.5).text_color(t.muted).child(this.hub ? tilde(this.hub, home()) + (this.org ? `  ·  ${this.org}` : "") : ""))
          )
          .child(
            this.button("update", "pull", this.width < 330 ? "" : "Update", (cx) => this.act(cx, "update", "Updating…", ["update"]), {
              busy: this.busy.update ?? null,
              tip: "jade update: pull every app's default branch in main/",
            })
          )
          .child(
            div()
              .id("refresh")
              .size(26)
              .flex_none()
              .flex()
              .items_center()
              .justify_center()
              .rounded(7)
              .cursor_pointer()
              .text_color(t.muted)
              .hover((st) => st.bg(t.hover).text_color(t.foreground))
              .tooltip("Read again")
              .on_click((_e, cx) => this.refresh(cx))
              .child(this.loading ? svg(ICON("spinner")).size(13).spin(900) : svg(ICON("refresh")).size(13))
          )
      )
      .when(this.reports.length > 0, (el) =>
        el.child(
          h_flex()
            .flex_wrap()
            .gap_x(14)
            .gap_y(2)
            .child(stat(s.apps, s.apps === 1 ? "app" : "apps"))
            .child(stat(s.workspaces, s.workspaces === 1 ? "workspace" : "workspaces"))
            .child(stat(s.dirty, "with changes", t.ansi3))
            .child(stat(s.needs, s.needs === 1 ? "needs fixing" : "need fixing", t.blocked))
        )
      );
  }

  footer(t) {
    return v_flex()
      .gap(6)
      .px(12)
      .py(10)
      .border_t(1)
      .border_color(t.border)
      .bg(t.chrome)
      .child(
        h_flex()
          .flex_wrap()
          .gap(8)
          .items_center()
          .child(
            Input.new(this.input)
              .flex_grow(1)
              .flex_shrink(1)
              .flex_basis(140)
              .min_w(0)
              .h(30)
              .px(10)
              .items_center()
              .rounded(7)
              .border(1)
              .border_color(this.inputError ? t.blocked : t.input)
              .bg(t.background)
              .text_size(12.5)
              .text_color(t.foreground)
          )
          .child(
            this.button("new", "plus", "New workspace", (cx) => this.addWorkspace(cx), {
              primary: true,
              busy: this.busy.new ?? null,
              tip: "jade new <name> --all: a worktree of every app on branch <name>",
            })
          )
      )
      .when(Boolean(this.inputError), (el) => el.child(div().text_size(11.5).text_color(t.blocked).child(this.inputError)));
  }

  empty(t) {
    const looking = this.hub === undefined;
    return v_flex()
      .flex_1()
      .items_center()
      .justify_center()
      .gap(12)
      .p(24)
      .child(svg(ICON("jade")).size(34).text_color(looking ? t.dim : t.accent).when(looking, (el) => el.loop("opacity", { from: 0.35, to: 1, period: 1200 })))
      .child(div().text_size(14).font_semibold().text_color(t.foreground).child(looking ? "Looking for a jade hub…" : "Not in a jade hub"))
      .when(!looking, (el) =>
        el
          .child(div().text_size(12.5).text_color(t.muted).child("Focus a terminal inside one, or pick its folder (the one with .bare/ and jade.json)."))
          .child(
            this.button("pick", "open", "Choose folder", (cx) =>
              cx.spawn(async (cx) => {
                const dir = await pickFolder({ prompt: "Use this hub" });
                if (!dir) return;
                setShared("jade.root", dir);
                this.refresh(cx);
              }), { primary: true })
          )
      );
  }

  // The current workspace first and open, then main, then feature workspaces and review
  // workspaces under small headings, folded unless the user opened them.
  cards(ctx) {
    const { current, main, features, reviews } = arrangeCards(this.reports, ctx.current);
    const out = [...(current ? [current] : []), ...main].map((r) => this.card(r, ctx));
    if (features.length) out.push(this.section(ctx.t, "Workspaces", features.length), ...features.map((r) => this.card(r, ctx)));
    if (reviews.length) out.push(this.section(ctx.t, "Reviews", reviews.length), ...reviews.map((r) => this.card(r, ctx)));
    return out;
  }

  render(cx) {
    // Shown again after a while (or the timer's redraw): read now. Slack so a tick lands.
    if (Date.now() - this.readAt >= REFRESH_MS - 1000) this.refresh(cx, { quiet: true });
    const t = theme();
    const ctx = { t, ps: panes(), ags: agents(), spaceList: spaces() };
    ctx.shownSpace = ctx.spaceList.find((s) => s.active) ?? null;
    ctx.current = currentWorkspace(this.reports, ctx.shownSpace, focused()?.cwd, ctx.spaceList, ctx.ps);
    const base = v_flex()
      .id("root")
      .size_full()
      .bg(t.canvas ?? t.background)
      .on_size_change((size, cx) => {
        if (Math.abs(size.width - this.width) > 1) {
          this.width = size.width;
          cx.notify();
        }
      });
    if (!this.hub) return base.child(this.empty(t));
    const list = div()
      .id("jade-workspaces")
      .overflow_y_scroll()
      .p(PAD)
      .flex()
      .flex_row()
      .flex_wrap()
      .items_start()
      .content_start()
      .gap(GAP)
      .children(this.cards(ctx))
      .when(this.reports.length === 0 && !this.loading, (el) => el.child(div().p(12).text_color(t.dim).child("No workspaces yet.")));
    // A popup is as tall as its content (up to its height), so there the list sizes to
    // its cards; in a pane or tab it fills what the header and footer leave.
    const body = props()?.overlay
      ? div().relative().max_h(POPUP_LIST_MAX).child(list.max_h(POPUP_LIST_MAX)).child(Scrollbar.vertical("jade-workspaces").absolute().inset_0())
      : div().relative().flex_1().min_h(0).child(list.size_full()).child(Scrollbar.vertical("jade-workspaces").absolute().inset_0());
    return base.child(this.header(t)).child(body).child(this.footer(t));
  }
}
