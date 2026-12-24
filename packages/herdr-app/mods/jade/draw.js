// What the jade panel looks like: plain functions over the Jade view's state.
// Its actions and reads stay in main.js; these only call them.

import { div, svg } from "gpui-kit";
import { v_flex, h_flex, Input, Scrollbar } from "gpui-base";
import { props, theme, spaces, panes, agents, home } from "herdr";
import {
  agentsIn,
  appState,
  behindCount,
  inside,
  isTicket,
  mostUrgent,
  originNote,
  problems,
  removalWarnings,
  spaceForWorkspace,
  shownApps,
  summary,
  tilde,
} from "./model.js";

const ICON = (name) => `mods/jade/icons/${name}.svg`;
const PAD = 12;
const GAP = 10;
const MIN_CARD = 380;
const POPUP_LIST_MAX = 620;

function button(id, icon, label, action, { primary = false, danger = false, busy = null, tip = null } = {}) {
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
function statusMark(status, t, size = 12) {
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

function pill(text, fg, bg) {
  return div().flex_none().px(6).h(17).rounded(5).bg(bg).text_size(10.5).font_medium().text_color(fg).flex().items_center().child(text);
}

function appRow(view, report, app, i, ctx) {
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
  const narrow = view.width < 330;
  return h_flex()
    .id(`app-${report.workspace}-${i}`)
    .h(28)
    .px(10)
    .mx(4)
    .gap(8)
    .items_center()
    .rounded(6)
    .text_size(12.5)
    .when(app.present, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => cx.spawn(async (cx) => view.openApp(report, app, cx))))
    .when(Boolean(state.label), (el) => el.tooltip(state.label))
    .child(h_flex().w(12).flex_none().justify_center().child(glyph))
    .child(div().flex_1().min_w(0).truncate().text_color(app.present ? t.foreground : t.dim).child(app.name))
    .when(state.kind === "dirty", (el) => el.child(div().flex_none().text_size(11).text_color(t.ansi3).child(state.label)))
    .when(app.present && app.published === false, (el) => el.child(pill("local", t.muted, t.raised)))
    .when(origin?.kind === "base", (el) => el.child(div().flex_none().text_size(11).text_color(t.ansi3).child(origin.text).tooltip(origin.label)))
    .when(origin?.kind === "origin", (el) => el.child(pill(origin.text, t.blocked, t.blocked + "22").tooltip(origin.label)))
    .when(Boolean(status), (el) => el.child(statusMark(status, t, 11)))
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
function section(t, label, count) {
  return h_flex()
    .w_full()
    .pt(6)
    .px(2)
    .gap(6)
    .items_baseline()
    .child(div().text_size(11).font_semibold().text_color(t.muted).child(label))
    .child(div().text_size(11).text_color(t.dim).child(String(count)));
}

function card(view, report, ctx, width) {
  const { t, ps, ags, shownSpace } = ctx;
  const target = { name: report.workspace, path: report.path };
  const isMain = report.workspace === "main";
  const space = spaceForWorkspace(target, ctx.spaceList, ps);
  const here = agentsIn(report.path, ags, ps);
  const status = mostUrgent(here.map((a) => a.status));
  const fixes = problems(report);
  const shown = Boolean(space && shownSpace && space.id === shownSpace.id);
  const review = isTicket(report.workspace);
  const fixKey = `fix-${report.workspace}`;
  const removeKey = `remove-${report.workspace}`;
  const confirming = !isMain && view.confirmingRemove === report.workspace;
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
  const dot = statusMark(status, t, 11) ?? div().size(7).mx(2).flex_none().rounded_full()
    .when(Boolean(space), (el) => el.bg(t.accent))
    .when(!space, (el) => el.border(1.5).border_color(t.dim));
  return v_flex()
    .id(`card-${report.workspace}`)
    .flex_none()
    .w(width)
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
        .on_click((_e, cx) => cx.spawn(async (cx) => view.openWorkspace(report, cx)))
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
                .when(review, (el) => el.child(pill("review", t.accent, t.accent + "22")))
            )
            .child(div().truncate().text_size(11.5).text_color(t.dim).child(meta))
        )
        .when(!shown, (el) =>
          el.child(
            button(`open-${report.workspace}`, space ? "chevron" : "open", space ? "Go" : "Open", (cx) => cx.spawn(async (cx) => view.openWorkspace(report, cx)), {
              tip: space ? `Go to the ${space.name} space` : "Open as a space: a root tab and one per app",
            })
          )
        )
        .when(!isMain, (el) =>
          el.child(
            button(
              `ask-remove-${report.workspace}`,
              "trash",
              "",
              (cx) => {
                view.confirmingRemove = confirming ? null : report.workspace;
                cx.notify();
              },
              { tip: "Delete this workspace…" }
            )
          )
        )
    )
    .when(Boolean(report.failed), (el) => el.child(div().px(12).pb(10).text_size(12).text_color(t.blocked).child(report.failed)))
    .when(!report.failed && !isMain && apps.length === 0, (el) =>
      el.child(div().px(12).py(8).border_t(1).border_color(t.border).text_size(12).text_color(t.dim).child("No apps yet: jade add <repo>, or jade create <name> for a new one."))
    )
    .when(apps.length > 0, (el) =>
      el.child(
        v_flex()
          .pt(3)
          .pb(4)
          .border_t(1)
          .border_color(t.border)
          .children(apps.map((app, i) => appRow(view, report, app, i, ctx)))
      )
    )
    .when(fixes.length > 0, (el) =>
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
            button(fixKey, "wrench", "Fix", (cx) => view.act(cx, fixKey, "Fixing…", ["doctor", report.workspace]), {
              busy: view.busy[fixKey] ?? null,
              tip: "jade doctor: fixes drift, detached HEADs and missing .env files",
            })
          )
      )
    )
    .when(confirming, (el) => el.child(removeConfirm(view, report, here.length, Boolean(space), removeKey, t)));
}

// The yes-or-no under a card before `jade workspace remove` runs.
function removeConfirm(view, report, agentCount, spaceOpen, key, t) {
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
          button(`cancel-remove-${name}`, null, "Cancel", (cx) => {
            view.confirmingRemove = null;
            cx.notify();
          })
        )
        .child(
          button(`remove-${name}`, "trash", "Delete", (cx) => view.removeWorkspace(cx, report), {
            danger: true,
            busy: view.busy[key] ?? null,
            tip: `jade workspace remove ${name}`,
          })
        )
    );
}

function header(view, t) {
  const s = summary(view.reports);
  const stat = (n, word, color) =>
    h_flex()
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
            .child(h_flex().gap(6).items_baseline().child(div().text_size(15).font_semibold().text_color(t.foreground).child("jade")).when(Boolean(view.version), (el) => el.child(div().text_size(11).text_color(t.dim).child(`v${view.version}`))))
            .child(div().truncate().text_size(11.5).text_color(t.muted).child(view.hub ? tilde(view.hub, home()) + (view.org ? `  ·  ${view.org}` : "") : ""))
        )
        .child(
          button("update", "pull", view.width < 330 ? "" : "Update", (cx) => view.act(cx, "update", "Updating…", ["update"]), {
            busy: view.busy.update ?? null,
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
            .on_click((_e, cx) => view.refresh(cx))
            .child(view.loading ? svg(ICON("spinner")).size(13).spin(900) : svg(ICON("refresh")).size(13))
        )
    )
    .when(view.reports.length > 0, (el) =>
      el.child(
        h_flex()
          .gap(14)
          .child(stat(s.apps, s.apps === 1 ? "app" : "apps"))
          .child(stat(s.workspaces, s.workspaces === 1 ? "workspace" : "workspaces"))
          .child(stat(s.dirty, "with changes", t.ansi3))
          .child(stat(s.needs, s.needs === 1 ? "needs fixing" : "need fixing", t.blocked))
      )
    );
}

function footer(view, t) {
  return v_flex()
    .gap(6)
    .px(12)
    .py(10)
    .border_t(1)
    .border_color(t.border)
    .bg(t.chrome)
    .child(
      h_flex()
        .gap(8)
        .items_center()
        .child(
          Input.new(view.input)
            .flex_1()
            .h(30)
            .px(10)
            .items_center()
            .rounded(7)
            .border(1)
            .border_color(view.inputError ? t.blocked : t.input)
            .bg(t.background)
            .text_size(12.5)
            .text_color(t.foreground)
        )
        .child(
          button("new", "plus", "New workspace", (cx) => view.addWorkspace(cx), {
            primary: true,
            busy: view.busy.new ?? null,
            tip: "jade new <name> --all: a worktree of every app on branch <name>",
          })
        )
    )
    .when(Boolean(view.inputError), (el) => el.child(div().text_size(11.5).text_color(t.blocked).child(view.inputError)));
}

function empty(view, t) {
  const looking = view.hub === undefined;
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
          button("pick", "open", "Choose folder", (cx) => view.chooseHub(cx), { primary: true })
        )
    );
}

// main first, then feature workspaces and review workspaces, each under a small heading.
function cards(view, ctx, width) {
  const main = view.reports.filter((r) => r.workspace === "main");
  const reviews = view.reports.filter((r) => isTicket(r.workspace));
  const features = view.reports.filter((r) => r.workspace !== "main" && !isTicket(r.workspace));
  const out = main.map((r) => card(view, r, ctx, width));
  if (features.length) out.push(section(ctx.t, "Workspaces", features.length), ...features.map((r) => card(view, r, ctx, width)));
  if (reviews.length) out.push(section(ctx.t, "Reviews", reviews.length), ...reviews.map((r) => card(view, r, ctx, width)));
  return out;
}

// The whole panel.
export function draw(view, cx) {
  const t = theme();
  const ctx = { t, ps: panes(), ags: agents(), spaceList: spaces() };
  ctx.shownSpace = ctx.spaceList.find((s) => s.active) ?? null;
  const base = v_flex()
    .id("root")
    .size_full()
    .bg(t.canvas ?? t.background)
    .on_size_change((size, cx) => {
      if (Math.abs(size.width - view.width) > 1) {
        view.width = size.width;
        cx.notify();
      }
    });
  if (!view.hub) return base.child(empty(view, t));
  // Columns of cards about 380px wide, as many as fit.
  const inner = Math.max(0, view.width - PAD * 2);
  const columns = Math.max(1, Math.min(view.reports.length || 1, Math.floor((inner + GAP) / (MIN_CARD + GAP))));
  const cardWidth = Math.floor((inner - GAP * (columns - 1)) / columns);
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
    .children(cards(view, ctx, cardWidth))
    .when(view.reports.length === 0 && !view.loading, (el) => el.child(div().p(12).text_color(t.dim).child("No workspaces yet.")));
  // A popup is as tall as its content (up to its height), so there the list sizes to
  // its cards; in a pane or tab it fills what the header and footer leave.
  const body = props()?.overlay
    ? div().relative().max_h(POPUP_LIST_MAX).child(list.max_h(POPUP_LIST_MAX)).child(Scrollbar.vertical("jade-workspaces").absolute().inset_0())
    : div().relative().flex_1().min_h(0).child(list.size_full()).child(Scrollbar.vertical("jade-workspaces").absolute().inset_0());
  return base.child(header(view, t)).child(body).child(footer(view, t));
}
