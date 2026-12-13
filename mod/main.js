// Flow: every machine, space, repo and terminal as one zoomable diagram, with
// Flow can also act on sessions through Herdr. See README.md for details.
//
//
// Three views, so that moving around stays cheap (Herdr's script engine is
// slow to draw): Flow itself only places the world and takes the input; World
// draws the diagram and is rebuilt only when the data, the zoom or the
// selection changes; Hud draws the bar, the legend and the inspector.

import { View, div, svg, image, PathBuilder } from "gpui-kit";
import { h_flex, v_flex, TextView, EditorState, Editor, ScrollHandle, InputState, Input } from "gpui-base";
import * as fs from "fs/promises";
import { terminals, spaces, agents, panes, machines, theme, settings, props, run, exec, hc, appHome, closeOverlay, nextCommand, checking, readTextFile, home as userHome, layout as appLayout, window as appWindow, shared, setShared, focused, knownAgents, notify } from "herdr";
import { buildModel, signature, parseProbe, userConfig, taskPaths, sessionOf, machineName } from "./model.js";
import { layout, route, chipLine, NODE } from "./layout.js";

const ICONS = "mods/flow/icons";
const MONO = "JetBrains Mono";
const Z_MIN = 0.08, Z_MAX = 8;
// Semantic zoom: what a terminal's card has room for at each scale.
const Z_NAMES = 0.3, Z_DETAIL = 0.75, Z_MORE = 1.7, Z_TEXT = 3;
const BAR = 40;
const GLIDE = 320; // ms a card takes to glide to a new place
const STILL = 0; // a transition that takes no time
const ANIMATE = true; // off until the glide has been seen working
const FOOT = 84;
// How a file's text can be shown: Markdown laid out, code coloured by the
// app's own code view (by extension), anything else as plain text.
const CODE = { js: "js", mjs: "js", cjs: "js", jsx: "js", ts: "js", tsx: "js", mts: "js", cts: "js", py: "py", sh: "sh", bash: "sh", zsh: "sh", json: "json", jsonc: "json",
  go: "go", rs: "rs", toml: "yaml", yaml: "yaml", yml: "yaml", css: "css", html: "html", rb: "rb", sql: "sql", c: "c", h: "c", cpp: "cpp", java: "java", swift: "swift", kt: "kt" };
const extOf = (p) => (/\.([A-Za-z0-9]+)$/.exec(p ?? "")?.[1] ?? "").toLowerCase();
const kindOf = (file) => (/^(md|markdown)$/.test(extOf(file.real)) ? "markdown" : CODE[extOf(file.real)] ? "code" : "plain");
// How much of a file is loaded for reading: enough for any instruction file.
const FILE_CHARS = 60000, FILE_LINES = 1200;
const SCOPE = { repo: null, nested: "nested", user: "user-level", task: "named in its task", edited: "edited", new: "new", read: "read" };
// An agent's work as a few words: "3 edited · 1 new · 2 read".
function workBadge(n) {
  const ed = n.work.changed.filter((x) => x.kind === "edited").length, nw = n.work.changed.length - ed, rd = n.work.read.length;
  return [ed ? `${ed} edited` : null, nw ? `${nw} new` : null, rd ? `${rd} read` : null].filter(Boolean).join(" · ");
}

// The one open copy, for the two nested views to read from.
const S = { flow: null };

const tint = (color, alpha) => (/^#[0-9a-f]{6}$/i.test(color ?? "") ? color + Math.round(alpha * 255).toString(16).padStart(2, "0") : color);
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const icon = (name, color, size) => svg(`${ICONS}/${name}.svg`).flex_none().w(size).h(size).text_color(color);
const home = (p) => (p ?? "").replace(/^\/(Users|home)\/[^/]+/, "~");
const strip = (s) => s.replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b[@-_]/g, "");

// The terminal's rows, put back into the paragraphs they were before its width
// broke them, so the panel can wrap them to its own width. A row was broken by
// the width when the next row's first word would not have fitted after it and
// the next row starts where this paragraph's text starts. Drawn boxes, tables
// and rules stay row by row.
const DRAWN = { test: (row) => (row.match(/[\u2500-\u257f\u2580-\u259f]/g) || []).length >= 3 };
const LEAD = /^(\s*)((?:(?:[-*•·⏺⎿└❯›>✻✔✗☐☒]|\d{1,3}[.)])\s+)+)?/;
export function paragraphs(rows, cols) {
  const width = cols || Math.max(40, ...rows.map((r) => r.length));
  const out = [];
  let cur = null;
  // A long run of spaces inside a row (something pushed to the right end) closes up.
  rows = rows.map((r) => (DRAWN.test(r) ? r : r.replace(/(\S) {20,}(?=\S)/g, "$1    ")));
  for (let k = 0; k < rows.length; k++) {
    const row = rows[k];
    const drawn = DRAWN.test(row);
    if (cur && cur.more && row && !drawn) cur.text += cur.glue + row.trimStart();
    else {
      const m = LEAD.exec(row);
      // Text pushed far to the right (a status at the row's end) starts at the left here.
      const far = !drawn && m[1].length > 16;
      const hang = drawn || far ? "" : m[0];
      cur = { hang, text: far ? row.trimStart() : row.slice(hang.length), drawn, rule: drawn && /^\s*(.)\1{7,}\s*$/.test(row) };
      out.push(cur);
    }
    cur.more = false;
    const next = rows[k + 1];
    if (drawn || !row || !next || DRAWN.test(next)) continue;
    const lead = LEAD.exec(next);
    const word = /^\s*(\S*)/.exec(next)[1].length;
    const cut = row.length >= width; // the terminal itself broke it, mid-word or not
    const fits = row.length + 1 + word <= width - 1;
    const aligned = !lead[2] && lead[1].length === cur.hang.length && cur.hang.length + cur.text.length > 0;
    if (cut ? !lead[2] && lead[1].length <= cur.hang.length : !fits && aligned) (cur.more = true), (cur.glue = cut && lead[1].length === 0 && cur.hang.length === 0 ? "" : " ");
  }
  return out;
}

const STATUS = {
  working: { word: "Working", color: (t) => t.working },
  // Queued at the resource gate: paused, not at work. Its own colour, still.
  waiting: { word: "Waiting for slot", color: (t) => t.ansi5 ?? t.idle ?? t.dim },
  blocked: { word: "Needs you", color: (t) => t.blocked },
  done: { word: "Done", color: (t) => t.done },
  idle: { word: "Idle", color: (t) => t.idle ?? t.dim },
};
// What a card says it is doing: its status, or what its processes show.
const short = (x, k) => (x.length > k ? `${x.slice(0, k - 1)}…` : x);
function statusWord(n, f, room = 22) {
  const word = STATUS[n.status]?.word ?? "No status";
  if (n.gate?.waits.length) return "Waiting for slot";
  if (n.waits?.length) {
    const w = n.waits[0];
    return `Waiting on ${w.on ? short(f?.model.nodes.get(w.on)?.name ?? w.on, room) : "its helpers"}`;
  }
  if (n.status && n.status !== "working" && n.running?.length) return `${word} · ${n.running.length} running`;
  return word;
}
const statusColor = (t, s) => STATUS[s]?.color(t) ?? t.dim;

// The host's resource gate (`gate status --json`), as a session's badge: the
// slot it holds, or that it is queued for one, and for how long. The commands
// are in its hover.
function gateWord(g) {
  if (g.waits.length) return `waiting for ${g.waits[0].pool} slot · ${since(g.waits[0].since)}`;
  const h = g.holds[0];
  return `${h.pool} slot ${h.slot ?? ""} · ${since(h.since)}${g.holds.length > 1 ? ` +${g.holds.length - 1}` : ""}`;
}
const gateColor = (t, g) => (g.waits.length ? statusColor(t, "waiting") : t.working);
const gateLines = (g) => [
  ...g.holds.map((h) => `Holds ${h.pool} slot ${h.slot ?? ""} for ${since(h.since)}: ${h.cmd}`),
  ...g.waits.map((w) => `Waiting for a ${w.pool} slot for ${since(w.since)}: ${w.cmd}`),
];
function gatePill(t, g, fz, maxW) {
  const c = gateColor(t, g);
  return div().id(`gate-${g.holds[0]?.since ?? g.waits[0]?.since}`).flex_none().max_w(maxW).truncate().px(5).rounded(4).bg(tint(c, 0.16)).text_size(fz).text_color(c)
    .tooltip(gateLines(g).join("\n")).child(gateWord(g));
}
// The same, for a whole host: slots taken of each pool, who waits, and why
// it would refuse. Null when that host's gate has not answered.
function hostGate(f, machine) {
  const g = f?.extra?.gate?.[machine ?? ""];
  if (!g) return null;
  const n = (pool) => g.leases.filter((l) => l.pool === pool).length;
  const h = { heavy: n("heavy"), job: n("job"), wait: g.leases.filter((l) => l.pool.startsWith("wait:")).length,
    H: g.limits?.heavy_slots ?? 0, J: g.limits?.job_slots ?? 0, off: Boolean(g.off), over: g.overloaded ?? [] };
  h.spawnOver = Array.isArray(g.spawn_overloaded) ? g.spawn_overloaded : null;
  h.spawnText = h.spawnOver === null ? "Worker start status unavailable"
    : h.off ? "Worker starts disabled"
    : h.spawnOver.length ? "Worker starts deferred" : "Resources allow worker starts";
  h.busy = h.heavy + h.job + h.wait > 0 || h.off || h.over.length > 0 || Boolean(h.spawnOver?.length);
  h.full = h.H > 0 && h.heavy >= h.H;
  h.text = [`heavy ${h.heavy}/${h.H}`, `job ${h.job}/${h.J}`, h.wait ? `${h.wait} waiting` : null, h.off ? "gate off" : null, h.over.length ? "overloaded" : null].filter(Boolean).join(" · ");
  h.tip = [
    `Resource gate on ${machineName(machine)}: ${h.text}`,
    `CPU pressure ${g.cpu_pressure_pct ?? "n/a"}${g.cpu_pressure_pct != null ? "%" : ""} · load ${g.load1} on ${g.cpus} CPUs · memory free ${Math.round(g.mem_available_pct)}% (${Math.round(g.mem_available_gb)} GB) · disk ${Math.round(g.disk_used_pct)}% used`,
    h.spawnText,
    ...(h.spawnOver ?? []).map((x) => `Worker start: ${x}`),
    ...h.over.map((x) => `Heavy work: ${x}`),
    ...g.leases.map((l) => `${l.pool.startsWith("wait:") ? `waiting (${l.pool.slice(5)})` : `${l.pool} ${l.slot}`} · ${l.terminal ?? "?"} ${l.name ?? ""} · ${since((Number(l.started) || 0) * 1000)} · ${l.command ?? ""}`),
  ].join("\n");
  return h;
}
const hostColor = (t, h) => (h.off || h.over.length || h.spawnOver?.length ? t.blocked : h.wait ? statusColor(t, "waiting") : h.full ? t.ansi3 ?? t.blocked : t.muted);
const EDGE = {
  reports: { label: "Reports to (parent)", width: 2, dash: null },
  spawned: { label: "Started by", width: 1.5, dash: [2, 5] },
  info: { label: "Named in its task / message link", width: 1.5, dash: [9, 5] },
  depends: { label: "Depends on (files)", width: 1, dash: [3, 4] },
  sent: { label: "Messages sent (hc send)", width: 1.2, dash: null },
  overlap: { label: "Overlap warning", width: 2.2, dash: [3, 3], bare: true },
  telegram: { label: "Telegram topic", width: 1.5, dash: [1, 4], bare: true },
};
const edgeColor = (t, kind, status) => kind === "depends" ? t.muted : kind === "info" ? t.accent : kind === "sent" ? t.ansi5 ?? t.accent
  : kind === "overlap" ? t.ansi9 ?? t.ansi1 ?? t.blocked : kind === "telegram" ? t.ansi12 ?? t.ansi4 ?? t.accent : statusColor(t, status);

// Three looks for the same map (s cycles them). Classic colours every card
// by its status. Calm keeps colour for what is at work or needs you, and
// draws the rest in the theme's quiet greys. Focus is Calm with everything
// that isn't at work or waiting for you pushed back.
const LOOKS = ["calm", "focus", "classic"];
const LOOK_NAME = { calm: "Calm", focus: "Focus", classic: "Classic" };
const loud = (s) => s === "working" || s === "blocked";
// A card's fill when it is too small for words, and its edge.
function cardTone(t, look, n, sc) {
  if (look === "classic") {
    const quiet = !n.status || n.status === "idle";
    return { far: tint(sc, quiet ? 0.28 : 0.6), edge: tint(sc, quiet ? 0.45 : 0.9) };
  }
  if (loud(n.status)) return { far: tint(sc, n.status === "blocked" ? 0.75 : 0.6), edge: sc };
  if (n.status === "waiting") return { far: tint(sc, 0.35), edge: tint(sc, 0.75) };
  return { far: tint(t.foreground, n.status === "done" ? 0.13 : 0.07), edge: n.status === "done" ? tint(t.foreground, 0.22) : tint(t.foreground, 0.12) };
}
// How far a card recedes in this look (on top of age and selection).
const lookDim = (look, n) => (look === "focus" && !loud(n.status) ? (n.status === "waiting" ? 1 : 0.42) : 1);

// How thick a line of messages is drawn: 1 is thin, 5 clearly more, 20 and up
// heavy, and never wider than the free strip it runs in.
const msgWidth = (count) => Math.min(6.5, 1.5 + 1.05 * Math.log2(Math.max(1, count)));

// "3h ago", from a time in ms.
// The same, short enough to sit on a line: 4m, 3h, 2d.
function since(at, now = Date.now()) {
  const m = Math.max(0, Math.round((now - at) / 60000));
  return m < 1 ? "now" : m < 60 ? `${m}m` : m < 48 * 60 ? `${Math.round(m / 60)}h` : `${Math.round(m / 1440)}d`;
}
function ago(at, now = Date.now()) {
  const m = Math.max(0, Math.round((now - at) / 60000));
  return m < 1 ? "just now" : m < 60 ? `${m}m ago` : m < 48 * 60 ? `${Math.round(m / 60)}h ago` : `${Math.round(m / 1440)}d ago`;
}

// When a card last did anything, as a small chip: "12m ago", "now" while it works.
// Its colour is working's, strong while recent and quieter the older it is.
function lastChip(t, n, fz) {
  const live = n.status === "working";
  if (!live && !n.activeAt) return null;
  const mins = live ? 0 : (Date.now() - n.activeAt) / 60000;
  const a = live ? 1 : mins < 5 ? 0.95 : mins < 30 ? 0.85 : mins < 120 ? 0.72 : mins < 720 ? 0.6 : mins < 2880 ? 0.5 : 0.42;
  const c = mins < 720 ? t.working : t.foreground;
  return div().flex_none().px(5).rounded(4).bg(tint(c, a * 0.2)).text_size(fz).font_medium().text_color(tint(c, a))
    .child(live ? "now" : ago(n.activeAt));
}

// How much a quiet agent recedes: nothing in its first quarter hour, then
// slowly, to at most 38% after a day, so idle things stay easy to read.
function fadeOf(n, now = Date.now()) {
  if (!n?.activeAt || n.status === "working" || n.status === "waiting" || n.status === "blocked") return 0;
  const mins = (now - n.activeAt) / 60000;
  return mins <= 15 ? 0 : Math.min(0.38, (0.38 * Math.log(mins / 15)) / Math.log(96));
}

// A project's colour, the same wherever it runs, from the theme's own.
function projectColor(t, name) {
  const list = [t.ansi4, t.ansi5, t.ansi6, t.ansi2, t.ansi3, t.ansi12, t.ansi13, t.ansi14];
  let h = 0;
  for (const ch of name ?? "") h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return list[h % list.length] ?? t.accent;
}

function programIcon(p, size, color) {
  if (!p?.icon) return icon("terminal", color, size);
  return p.tint ? svg(p.icon).flex_none().w(size).h(size).text_color(color) : image(p.icon).flex_none().w(size).h(size);
}

// A status at a glance: a turning arc while it works, a filled dot when it
// needs you or is done, a hollow one when idle. Idle things stay still.
function statusMark(t, status, size) {
  const c = statusColor(t, status);
  if (status === "working") return icon("spinner", c, size + 2).spin(900);
  if (status === "waiting") return icon("hourglass", c, size + 3);
  if (status === "blocked") return div().flex_none().w(size).h(size).rounded_full().bg(c).loop("opacity", { from: 0.35, to: 1, period: 1400 });
  if (status === "done") return div().flex_none().w(size).h(size).rounded_full().bg(c);
  return div().flex_none().w(size).h(size).rounded_full().border(1.5).border_color(c);
}

function counts(t, k, f) {
  const out = [];
  for (const s of ["blocked", "working", "waiting", "done", "idle"]) {
    if (!k[s]) continue;
    out.push(h_flex().flex_none().gap(3).items_center().child(statusMark(t, s === "working" ? "done" : s, Math.max(6, f * 0.6)).when(s === "working", (el) => el.bg(t.working)))
      .child(div().text_size(f - 1.5).text_color(statusColor(t, s)).font_medium().child(String(k[s]))));
  }
  if (k.other) out.push(div().flex_none().text_size(f - 1.5).text_color(t.dim).child(`+${k.other}`));
  return out;
}

// ───────────────────────────── the diagram ─────────────────────────────

// Native path builders are expensive across the script bridge. Each retained
// view draws a contiguous slice under its own render deadline.
const EDGE_BATCHES = 8;

class RouteBatch extends View {
  init(p) {
    this.batch = p.batch;
    this.moved = p.moved;
  }

  render() {
    const f = S.flow;
    if (!f?.lay) return div();
    const t = theme(), z = f.v.z;
    const g = f.glidePhase() ? f.glide : null;
    if (this.moved && !g) return div();
    const size = Math.ceil(f.routes.length / EDGE_BATCHES);
    const kids = [];
    for (const e of f.routes.slice(this.batch * size, (this.batch + 1) * size)) {
      if (e.id === f.hovered || e.id === f.pinned || Boolean(g?.lines.has(e.id)) !== this.moved) continue;
      kids.push(...World.line(t, f, e, z, f.sel, "stroke"));
    }
    return div().absolute().left(0).top(0).size_full().children(kids);
  }
}

class World extends View {
  init(_props, cx) {
    this.still = Array.from({ length: EDGE_BATCHES }, (_, batch) => cx.new(RouteBatch, { batch, moved: false }));
    this.moved = Array.from({ length: EDGE_BATCHES }, (_, batch) => cx.new(RouteBatch, { batch, moved: true }));
  }

  update(p) {
    for (const view of [...this.still, ...this.moved]) view.set_props(p);
  }

  render() {
    const f = S.flow;
    const t = theme();
    if (!f?.lay) return div();
    const { model, lay } = f;
    const z = f.v.z;
    const sel = f.sel;
    const cull = f.cullRect();
    f.culled = cull;
    const inView = (r) => !cull || (r.x < cull.x1 && r.x + r.w > cull.x0 && r.y < cull.y1 && r.y + r.h > cull.y0);
    const kids = [];

    // When the arrangement has just changed, cards and boxes glide to their
    // new places, natively: what is new fades in, what left fades out, and
    // the lines that changed come back once things have arrived. At any other
    // time (zooming, panning) nothing is animated.
    const ph = f.glidePhase(), g = ph ? f.glide : null;
    // The transitions are always declared (the app only animates from a place
    // it has been tracking), with no duration unless something is gliding.
    const mv = ph ? { duration: GLIDE, easing: "ease-in-out" } : STILL;
    const arrive = { duration: 220, easing: "ease-out" };
    this.fx = !ANIMATE ? { move: (el) => el, show: (el, _id, op = 1) => (op < 1 ? el.opacity(op) : el), leave: (el) => el.opacity(0) } : {
      move: (el) => el.transition("left", mv).transition("top", mv).transition("width", mv).transition("height", mv),
      show: (el, id, op = 1) => (g?.fresh.has(id) ? el.opacity(ph === 1 ? 0 : op).transition("opacity", ph === 1 ? STILL : arrive) : el.opacity(op).transition("opacity", STILL)),
      leave: (el) => el.opacity(0).transition("opacity", { duration: 170, easing: "ease-in" }),
    };
    const late = (id, list) => div().id(id).absolute().left(0).top(0).w(lay.w * z).h(lay.h * z).opacity(ph === 1 ? 0 : 1).transition("opacity", ph === 2 ? arrive : STILL).children(list);
    const ghosts = ph === 1 ? g.ghosts : [];

    // Containers, outermost first.
    const boxes = [...model.containers.values()].map((c) => [c, lay.rects.get(c.id)]).filter(([, r]) => r).sort((a, b) => a[1].depth - b[1].depth);
    for (const x of ghosts) if (x.box) kids.push(this.container(t, f, x.box, x.r, g.z, true));
    for (const [c, r] of boxes) kids.push(this.container(t, f, c, r, z));

    // Edges, over the containers and under the cards.
    // Lines, over the containers and under the cards; the one under the
    // pointer last, so it is on top with what it is.
    const touching = f.touching;
    const isHot = (e) => e.id === f.hovered || e.id === f.pinned;
    const still = [], moved = [], marks = [], movedMarks = [];
    for (const e of f.chips) (g?.lines.has(e.id) ? moved : still).push(...this.chipEdge(t, f, e, z, sel));
    if (z >= Z_NAMES) {
      for (const e of f.routes) {
        if (isHot(e)) continue;
        f.over = g?.lines.has(e.id) ? movedMarks : marks;
        World.line(t, f, e, z, sel, "marks");
      }
    }
    kids.push(...still, ...this.still);
    if (g) kids.push(late("lines-in", [...moved, ...this.moved]));

    for (const x of ghosts) if (x.node) kids.push(...this.node(t, f, x.node, x.r, g.z, null, touching, true));
    for (const [id, r] of lay.rects) {
      if (r.file && inView(r)) kids.push(this.file(t, f, r, z, id));
      if (!r.node || !inView(r)) continue;
      kids.push(...this.node(t, f, model.nodes.get(id), r, z, sel, touching));
    }
    kids.push(...marks);
    kids.push(...this.labels(t, f, boxes, z, inView));
    if (movedMarks.length) kids.push(late("marks-in", movedMarks));
    for (const hot of f.routes.filter(isHot)) {
      f.over = [];
      kids.push(...World.line(t, f, hot, z, sel), ...f.over);
    }
    f.over = [];
    // A card too small to read, under the pointer: who it is and what it is doing.
    const tipId = f.hovered?.startsWith("n:") && z < Z_DETAIL ? f.hovered.slice(2) : null;
    const tipAt = tipId && lay.rects.get(tipId), tn = tipId && model.nodes.get(tipId);
    if (tipAt && tn) kids.push(this.tip(t, f, tn, tipAt, z));
    // What is on screen now: the next change is measured against it.
    f.drawn = { at: f.places(lay, z), lines: f.lineSigs(z), lay, model, z };
    // Closest in, the open file's text, in place and scrollable.
    const open = f.current();
    if (open?.rect && z >= Z_TEXT) kids.push(this.fileText(t, f, open.rect, open.file, z));
    return div().relative().w(lay.w * z).h(lay.h * z).children(kids);
  }

  // Zoomed out past the point a box's own header can be read: its name stays,
  // at a size that can, with how many are at work or need you. The outermost
  // sit on their box's top edge; the next level in, just inside theirs.
  labels(t, f, boxes, z, inView) {
    if (34 * z >= 16) return [];
    const out = [];
    for (const [c, r] of boxes) {
      if (r.folded || r.depth > 1 || !inView(r)) continue;
      const top = r.depth === 0, w = r.w * z;
      if (w < (top ? 44 : 64)) continue;
      const fz = top ? 13 : 11, h = fz + 8;
      const pc = projectColor(t, c.project);
      const ink = c.kind === "space" ? pc : t.foreground;
      const hush = f.look === "focus" && !(c.counts?.working || c.counts?.blocked);
      const k = c.counts ?? {};
      const busy = (s, n) => (n ? h_flex().flex_none().gap(3).items_center().child(statusMark(t, s, 6)).child(div().text_size(fz - 2).font_medium().text_color(statusColor(t, s)).child(String(n))) : null);
      const kindIcon = c.kind === "machine" ? (c.machine ? "server" : "laptop") : c.kind === "space" ? "apps" : c.kind === "folder" ? "folder" : "branch";
      out.push(h_flex().id(`lb-${c.id}`).absolute().left(r.x * z + (top ? 8 : 4)).top(r.y * z + (top ? -h / 2 : 2)).max_w(Math.max(40, w - 12)).h(h).px(6).gap(5).items_center()
        .rounded(5).bg(t.chrome).border_1().border_color(top ? tint(ink, 0.5) : t.border).opacity(hush ? 0.6 : 1)
        .cursor_pointer().on_mouse_down("left", () => { f.itemDown = true; }).on_click(() => { if (!f.dragged) f.toggle(c.id); })
        .when(w >= 110, (el) => el.child(icon(kindIcon, hush ? t.dim : ink, fz - 1)))
        .child(div().min_w(0).truncate().text_size(fz).font_semibold().text_color(hush ? t.muted : ink).child(c.label))
        .when(w >= 150, (el) => el.children([busy("blocked", k.blocked), busy("working", k.working), busy("waiting", k.waiting)].filter(Boolean))));
    }
    return out;
  }

  fileText(t, f, at, file, z) {
    const r = { ...at, file };
    const got = f.fileBody(file);
    const w = Math.max(r.w * z, Math.min(760, f.size.width - 440)), h = Math.max(240, f.size.height - BAR - FOOT - 120);
    return v_flex().id("file-text").absolute().left(r.x * z).top(r.y * z).w(w).h(h).rounded(8).border_1().border_color(t.accent).bg(t.background).shadow_lg().overflow_hidden()
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_scroll_wheel((_e, cx) => cx.stop_propagation())
      .child(h_flex().flex_none().h(28).px(10).gap(8).items_center().border_b_1().border_color(t.border).bg(t.chrome)
        .child(icon("file", t.muted, 13))
        .child(div().flex_none().font_family(MONO).text_size(11.5).text_color(t.foreground).child(r.file.label))
        .when(Boolean(SCOPE[r.file.scope]), (el) => el.child(div().flex_none().text_size(10.5).text_color(t.accent).child(SCOPE[r.file.scope])))
        .child(div().flex_1().min_w(0).truncate().text_size(10.5).text_color(t.dim).child(`${machineName(r.file.machine)} · ${home(r.file.real)}`))
        .when(Boolean(got?.cut), (el) => el.child(div().flex_none().text_size(10.5).text_color(t.blocked).child(got.cut))))
      .child(f.fileView(t, file, got, "place", 11));
  }

  container(t, f, c, r, z, ghost = false) {
    const pc = projectColor(t, c.project);
    const isSpace = c.kind === "space";
    const isMachine = c.kind === "machine";
    const line = isSpace ? tint(pc, 0.55) : isMachine ? t.input ?? t.border : t.border;
    const bg = isSpace ? tint(pc, 0.06) : isMachine ? t.chrome : tint(t.surface, 0.7);
    const head = 34 * z;
    const fz = clamp(12.5 * z, 10.5, 14.5);
    const showHead = r.folded || head >= 16;
    const kindIcon = isMachine ? (c.machine ? "server" : "laptop") : isSpace ? "apps" : c.kind === "folder" ? "folder" : "branch";
    const sub = c.kind === "worktree" ? `worktree of ${c.worktree}` : c.kind === "repo" ? c.branch ?? "" : c.kind === "folder" ? (home(c.path) === c.label ? "" : home(c.path)) : isMachine && c.state && c.state !== "ready" ? c.state : "";
    const w = r.w * z, h = r.h * z;
    const hush = f.look === "focus" && !(c.counts?.working || c.counts?.blocked);
    const titleColor = hush ? t.muted : isSpace ? pc : t.foreground;
    const header = h_flex().id(`ch-${c.id}`).absolute().left(0).top(0).w(w).h(r.folded ? Math.max(h, 0) : Math.max(head, 14)).px(clamp(10 * z, 3, 12)).gap(clamp(7 * z, 3, 8)).items_center()
      .cursor_pointer().hover((s) => s.bg(tint(t.foreground, 0.05)))
      .on_mouse_down("left", () => { f.itemDown = true; })
      .on_click((_e, cx) => { if (!f.dragged) f.toggle(c.id); })
      .when(w >= 60, (el) => el
        .when(fz * 0.9 <= Math.max(head, 14), (el) => el.child(icon(r.folded ? "chevron-right" : "chevron-down", t.dim, clamp(11 * z, 8, 12))))
        .child(icon(kindIcon, isSpace ? pc : t.muted, clamp(14 * z, 10, 15)))
        .child(div().flex_none().max_w(w * 0.6).truncate().text_size(fz).font_semibold().text_color(titleColor).child(c.label))
        .when(Boolean(sub) && w >= 220 && !r.folded, (el) => el.child(div().min_w(0).truncate().font_family(MONO).text_size(fz - 2).text_color(t.dim).child(sub)))
        .when(c.uncommitted > 0 && w >= 300 && !r.folded, (el) => el.child(div().flex_none().text_size(fz - 2).text_color(t.muted).child(`${c.uncommitted} uncommitted`)))
        .when(c.sharing > 1 && w >= 380 && !r.folded, (el) => el.child(div().flex_none().text_size(fz - 2).text_color(t.muted).child(`${c.sharing} agents, one checkout`)))
        .when(isMachine && r.depth === 0 && Boolean(hostGate(f, c.machine)) && w >= 260, (el) => {
          const hg = hostGate(f, c.machine), hc = hostColor(t, hg);
          return el.child(div().id(`hg-${c.id}`).flex_shrink(1).min_w(0).truncate().px(5).rounded(4).bg(tint(hc, 0.14)).text_size(fz - 2).text_color(hc).tooltip(hg.tip).child(hg.text));
        })
        .child(div().flex_1())
        .when(w >= 150, (el) => el.children(counts(t, c.counts, fz)))
        .when(r.folded && w >= 190, (el) => el.child(div().flex_none().text_size(fz - 2).text_color(t.dim).child(`${c.counts.total} session${c.counts.total === 1 ? "" : "s"}`))));
    const box = this.fx.move(div().id(`c-${c.id}`).absolute().left(r.x * z).top(r.y * z).w(w).h(h).rounded(clamp(10 * z, 3, 12)).border_1().border_color(line).bg(bg));
    return (ghost ? this.fx.leave(box) : this.fx.show(box, c.id))
      .when(r.folded, (el) => el.border_dashed())
      .when(showHead, (el) => el.child(header))
      .when(!r.folded && !c.nodes.length && !c.kids.length && z >= Z_NAMES, (el) => el.child(div().absolute().left(16 * z).top(head + 2).text_size(clamp(11 * z, 9, 12)).text_color(t.dim).child("No sessions")));
  }

  // A file an agent reads its instructions from: a chip you can open.
  file(t, f, r, z, id) {
    const fz = clamp(10.5 * z, 9.5, 11.5);
    const on = f.file === id;
    const x = r.x * z, y = r.y * z, w = r.w * z, h = r.h * z;
    const tg = r.file.scope === "telegram";
    const line = on ? t.accent : tg ? edgeColor(t, "telegram") : t.input ?? t.border;
    // Too small to read a file's name: Calm and Focus leave it out.
    if (h < 12 && f.look !== "classic" && !on) return div();
    if (h < 9) return this.fx.show(this.fx.move(div().id(`f-${id}`).absolute().left(x).top(y).w(w).h(h).rounded(3).border_1().border_dashed().border_color(line)), id);
    return this.fx.show(this.fx.move(h_flex().id(`f-${id}`).absolute().left(x).top(y).w(w).h(h)), id).px(clamp(6 * z, 3, 8)).gap(clamp(5 * z, 3, 6)).items_center().rounded(5).border_1().border_color(line).bg(on ? tint(t.accent, 0.12) : t.background)
      .when(!on, (el) => el.hover((s) => s.bg(t.hover)))
      .when(!on && !r.file.shared && !tg, (el) => el.border_dashed())
      .cursor_pointer()
      .on_mouse_down("left", () => { f.itemDown = true; })
      .on_click(() => { if (!f.dragged) r.file.scope === "telegram" ? f.select(r.file.users[0]) : f.openFile(id); })
      .child(icon("file", on ? t.accent : t.dim, clamp(11 * z, 7, 12)))
      .when(Boolean(r.file.tag), (el) => el.child(div().flex_none().text_size(fz - 1).text_color(t.accent).child(r.file.tag)))
      .child(div().min_w(0).truncate().font_family(MONO).text_size(fz).text_color(on || tg ? t.foreground : t.muted).child(r.file.label));
  }

  // One line between two cards, standing for everything between them: who
  // reports to whom, messages either way, a mention, an overlap. It runs
  // through the free strips, with an arrowhead at each end something goes to.
  static line(t, f, e, z, sel, part = "all") {
    const nodes = f.model.nodes;
    const flowPart = e.parts.find((x) => x.kind === "reports") ?? e.parts.find((x) => x.kind === "spawned");
    const child = flowPart ? nodes.get(flowPart.from) : null;
    const kind = e.primary;
    const quietLine = f.look !== "classic" && (kind === "reports" || kind === "spawned") && !loud(child?.status);
    const base = quietLine ? t.muted : edgeColor(t, kind, child?.status);
    const lit = sel && e.parts.some((x) => x.from === sel || x.to === sel);
    const hot = e.id === f.hovered || e.id === f.pinned;
    const sent = e.parts.filter((x) => x.kind === "sent");
    const count = sent.reduce((a, x) => a + x.count, 0);
    // Fainter when something else is chosen; a little with quiet and age.
    const age = kind === "sent" && sent.length ? clamp((Date.now() - Math.max(...sent.map((x) => x.last))) / 3600000 / (f.msgHours || 72), 0, 1) : 0;
    // A reports line last used long ago is quieter than one used just now.
    const talk = flowPart?.kind === "reports" ? [...(flowPart.up ?? []), ...(flowPart.down ?? [])] : [];
    const lastTalk = talk.length ? Math.max(...talk) : 0;
    const stale = lastTalk ? clamp((Date.now() - lastTalk) / 3600000 / 24, 0, 1) * 0.3 : 0;
    const alpha = hot || lit ? 1 : sel ? 0.13 : (kind === "info" ? 0.6 : kind === "sent" ? 0.85 - age * 0.45 : (flowPart && (!child?.status || child.status === "idle") ? 0.8 : 1) - (kind === "reports" ? stale : 0)) * (1 - fadeOf(child));
    const a2 = alpha * (f.look === "focus" && !hot && !lit && !loud(child?.status) ? 0.45 : quietLine ? 0.75 : 1);
    const color = a2 >= 0.99 ? base : tint(base, a2);
    const k = clamp(z, 0.6, 1.5);
    const width = ((kind === "sent" ? msgWidth(count) : EDGE[kind].width) + (hot ? 1.2 : lit ? 0.7 : 0)) * k;
    const P = e.pts.map((p) => ({ x: p.x * z, y: p.y * z }));
    const pad = 18;
    const x0 = Math.min(...P.map((p) => p.x)) - pad, y0 = Math.min(...P.map((p) => p.y)) - pad;
    const x1 = Math.max(...P.map((p) => p.x)) + pad, y1 = Math.max(...P.map((p) => p.y)) + pad;
    const ends = P.map((p) => ({ x: p.x - x0, y: p.y - y0 }));
    const toB = e.parts.some((x) => x.kind !== "overlap" && !x.rev), toA = e.parts.some((x) => x.kind !== "overlap" && x.rev);
    // An arrowhead grows a little with its line, and the line stops inside
    // it, so a thick line never pokes out past the tip.
    const arrow = (12.5 + Math.max(0, width / k - 2.5) * 1.5) * k;
    const short = (tip, from) => {
      const d = Math.hypot(tip.x - from.x, tip.y - from.y) || 1, by = Math.min(arrow * 0.75, d - 1);
      return { x: tip.x - ((tip.x - from.x) / d) * by, y: tip.y - ((tip.y - from.y) / d) * by };
    };
    const Q = ends.map((p, i) => (ends.length < 2 ? p : i === 0 && toA ? short(p, ends[1]) : i === ends.length - 1 && toB ? short(p, ends[i - 1]) : p));
    const place = (el) => el.absolute().left(x0).top(y0).w(x1 - x0).h(y1 - y0);
    // The path: straight runs joined by small rounded corners.
    const path = (w, dash) => {
      let b = PathBuilder.stroke(w).move_to(Q[0].x, Q[0].y);
      for (let i = 1; i < Q.length - 1; i++) {
        const a = Q[i - 1], c = Q[i], n = Q[i + 1];
        const r = Math.min(7 * k, Math.hypot(c.x - a.x, c.y - a.y) / 2, Math.hypot(n.x - c.x, n.y - c.y) / 2);
        const ua = Math.hypot(c.x - a.x, c.y - a.y) || 1, un = Math.hypot(n.x - c.x, n.y - c.y) || 1;
        b = b.line_to(c.x - ((c.x - a.x) / ua) * r, c.y - ((c.y - a.y) / ua) * r).curve_to(c.x + ((n.x - c.x) / un) * r, c.y + ((n.y - c.y) / un) * r, c.x, c.y);
      }
      b = b.line_to(Q[Q.length - 1].x, Q[Q.length - 1].y);
      return (dash ? b.dash_array(dash.map((d) => d * k)) : b).build();
    };
    const out = [];
    if (part !== "marks") {
      out.push(place(window.paint_path(path(width, EDGE[kind].dash), color)));
      // Arrowheads: at each end that something goes to.
      const head = (tip, from) => {
        const ang = Math.atan2(tip.y - from.y, tip.x - from.x), a = arrow;
        const h = PathBuilder.fill().move_to(tip.x, tip.y)
          .line_to(tip.x - a * Math.cos(ang - 0.46), tip.y - a * Math.sin(ang - 0.46))
          .line_to(tip.x - a * Math.cos(ang + 0.46), tip.y - a * Math.sin(ang + 0.46)).close().build();
        out.push(place(window.paint_path(h, sel && !lit && !hot ? color : tint(base, Math.max(alpha, 0.85)))));
      };
      if (toB) head(ends[ends.length - 1], ends[ends.length - 2]);
      if (toA) head(ends[0], ends[1]);
    }
    const atA = e.hub === e.b && Q.length > 1;
    const end = atA ? ends[0] : ends[ends.length - 1], turn = atA ? ends[1] : ends[ends.length - 2];
    // Above the line and clear of its arrowhead, against the card's edge on
    // the side the line comes from.
    const level = Math.abs(end.y - turn.y) < 1, fromLeft = turn.x <= end.x;
    const LW = 110, LH = 18, clear = arrow * 0.5 + 4;
    const mid = { x: level ? end.x + (fromLeft ? -30 : 30) : end.x, y: end.y };
    if (part !== "stroke") {
      // Beside its own end (the end that isn't shared with other lines): how
      // many messages each way, a warning's mark. On a trunk they would pile up.
      const tag = level ? { x: fromLeft ? end.x - 3 - LW : end.x + 3, y: end.y - clear - LH } : { x: end.x + clear, y: (end.y + turn.y) / 2 - LH / 2 };
      const marks = [];
      if (e.parts.some((x) => x.kind === "overlap")) marks.push(div().flex_none().w(15 * k).h(15 * k).rounded_full().bg(edgeColor(t, "overlap")).flex().items_center().justify_center().text_size(11 * k).font_bold().text_color(t.canvas).child("!"));
      if (sent.length && z >= 0.45) {
        const ab = sent.filter((x) => !x.rev).reduce((a, x) => a + x.count, 0), ba = count - ab;
        marks.push(div().flex_none().px(4).rounded(4).bg(t.canvas).border_1().border_color(tint(edgeColor(t, "sent"), 0.6)).text_size(clamp(10 * z, 9, 11)).text_color(edgeColor(t, "sent"))
          .child(`${ab && ba ? `${ab} ⇄ ${ba}` : String(count)}${z >= 0.8 ? ` · ${since(Math.max(...sent.map((x) => x.last)))}` : ""}`));
      } else if (kind === "reports" && lastTalk && z >= 0.8) {
        // With room: how long since the two last wrote to each other.
        marks.push(div().flex_none().px(3).rounded(4).bg(t.canvas).text_size(clamp(9.5 * z, 9, 10.5)).text_color(tint(base, 0.85)).child(since(lastTalk)));
      }
      // Drawn after the cards, so a card never hides its count.
      // The marks take the pointer too: over one, the line says what it is; a
      // click keeps that showing until the next click.
      if (marks.length && z >= Z_NAMES) {
        f.over.push(h_flex().absolute().left(x0 + tag.x).top(y0 + tag.y).w(LW).h(LH).when(level && fromLeft, (el) => el.justify_end())
          .child(h_flex().id(`m-${e.id}`).flex_none().gap(3).items_center().cursor_pointer()
            .on_hover((over) => f.hover(over ? e.id : null, e.id))
            .on_mouse_down("left", () => { f.itemDown = true; })
            .on_click(() => { if (!f.dragged) f.pin(e.id); })
            .children(marks)));
      }
    }
    if (part === "marks") return out;
    // At work: the line glows and fades, natively. Nothing travels along it.
    // Only the line it reports along: a "started by" line is history and stays still.
    if (flowPart?.kind === "reports" && child?.status === "working" && !(sel && !lit)) {
      out.push(place(div()).loop("opacity", { from: 0, to: 1, period: 1300 })
        .child(window.paint_path(path(width + 2.5 * k, [10, 8]), tint(base, 0.7)).absolute().left(0).top(0).size_full()));
    }
    // Under the pointer: a thin strip over each run takes the hover, and the
    // line says what it is.
    if (z >= Z_NAMES) {
      for (let i = 0; i < P.length - 1; i++) {
        const a = P[i], b = P[i + 1];
        out.push(div().id(`h-${e.id}-${i}`).absolute().left(Math.min(a.x, b.x) - 10).top(Math.min(a.y, b.y) - 10).w(Math.abs(b.x - a.x) + 20).h(Math.abs(b.y - a.y) + 20)
          .on_hover((over) => f.hover(over ? e.id : null, e.id)));
      }
    }
    if (hot) {
      const name = (id) => nodes.get(id)?.name ?? id;
      // What the line is, why Flow drew it, and what has gone along it.
      const says = [];
      const say = (text, dim = false) => says.push({ text, dim });
      const n2 = (k, word) => `${k} ${word}${k === 1 ? "" : "s"}`;
      const span = f.msgHours === 0 ? "in all" : f.msgHours === 1 ? "in the last hour" : f.msgHours === 24 ? "in the last 24h" : "in the last 7 days";
      for (const x of e.parts) {
        const A = name(x.from), B = name(x.to);
        if (x.kind === "reports") {
          const up = x.up ?? [], down = x.down ?? [], from = nodes.get(x.from);
          say(`${A} reports to ${B}`);
          const born = x.bornTo ? `${name(x.bornTo)}${x.ended ? " (ended)" : ""}` : null;
          if (x.via === "messages") say(`Why: its messages. ${n2(up.length, "report")} to ${B}, last ${ago(up[up.length - 1])}${born ? ` · started by ${born}` : ""}`, true);
          else if (x.via === "label") say("Why: its reports-to label", true);
          else if (x.via === "successor") say(`Why: ${born ?? "its starter"} named ${B} its successor`, true);
          else if (x.via === "inherited") say(`Why: its starter ${born ?? ""} ended; ${B} is that one's parent`, true);
          else say(up.length ? `Why: ${B} started it. ${n2(up.length, "report")} since, last ${ago(up[up.length - 1])}` : `Why: ${B} started it. No messages from it yet`, true);
          if (down.length) say(`${B} wrote to it ${n2(down.length, "time")}, last ${ago(down[down.length - 1])}`, true);
          if (from) say(`${A} is ${(STATUS[from.status]?.word ?? "without a status").toLowerCase()}${from.turn ? `, turn ${from.turn}` : ""}${from.activeAt ? ` · active ${ago(from.activeAt)}` : ""}`, true);
        } else if (x.kind === "spawned") say(`${A} was started by ${B}${nodes.get(x.from)?.parent && nodes.get(x.from).parent !== x.to ? `, and now reports to ${name(nodes.get(x.from).parent)}` : ""}`);
        else if (x.kind === "sent") say(`${A} → ${B}: ${n2(x.count, "message")} ${span}${x.all > x.count ? ` (${x.all} in all)` : ""}, last ${ago(x.last)}`);
        else if (x.kind === "info") say(`${A}'s task names ${B}`);
        else say(`Overlap: ${(x.why ?? []).join("; ")}`);
      }
      out.push(v_flex().absolute().left(x0 + mid.x - 20).top(y0 + mid.y + arrow * 0.5 + 8).px(9).py(6).gap(2).rounded(7).border_1().border_color(t.border).bg(t.popover).shadow_md()
        .children(says.slice(0, 10).map((x) => div().whitespace_nowrap().text_size(x.dim ? 10.5 : 11.5).text_color(x.dim ? t.muted : t.foreground).child(x.text))));
    }
    return out;
  }

  // A card's line to one of its chips: a file that is its alone, its Telegram topic.
  chipEdge(t, f, e, z, sel) {
    const style = EDGE[e.kind];
    const base = edgeColor(t, e.kind);
    const lit = sel && e.from === sel;
    const color = sel && !lit ? tint(base, 0.15) : base;
    const k = clamp(z, 0.6, 1.5);
    const pts = [e.p, e.q, e.c1, e.c2], pad = 12;
    const x0 = Math.min(...pts.map((p) => p.x)) * z - pad, y0 = Math.min(...pts.map((p) => p.y)) * z - pad;
    const x1 = Math.max(...pts.map((p) => p.x)) * z + pad, y1 = Math.max(...pts.map((p) => p.y)) * z + pad;
    const X = (p) => p.x * z - x0, Y = (p) => p.y * z - y0;
    const b = PathBuilder.stroke(style.width * k).move_to(X(e.p), Y(e.p)).cubic_bezier_to(X(e.q), Y(e.q), X(e.c1), Y(e.c1), X(e.c2), Y(e.c2)).dash_array(style.dash.map((d) => d * k)).build();
    return [window.paint_path(b, color).absolute().left(x0).top(y0).w(x1 - x0).h(y1 - y0)];
  }

  tip(t, f, n, r, z) {
    const sc = statusColor(t, n.status), i = n.info ?? {};
    const name = (id) => f.model.nodes.get(id)?.name ?? id;
    const c = f.model.containers.get(n.container);
    const cut = (x, k) => (x.length > k ? `${x.slice(0, k - 1)}…` : x);
    const said = i.recap ?? n.note ?? null;
    const rows = [
      [machineName(n.machine), n.short, [n.program?.name ?? n.kind, n.model].filter(Boolean).join(" ")].filter(Boolean).join(" · "),
      [n.project, c && c.kind !== "folder" ? c.label : home(n.cwd), n.branch ? `⑂ ${n.branch}` : null].filter(Boolean).join(" · "),
      n.parent ? `Reports to ${name(n.parent)}` : n.parentGone ? `Started by ${n.parentGone} (gone)` : null,
      ...(n.gate ? gateLines(n.gate).map((x) => cut(x, 90)) : []),
      ...(n.waits ?? []).map((w) => `Waiting on ${w.on ? name(w.on) : "its helpers"} for ${since(w.since)} (hc wait)`),
      n.running?.length ? `Still running: ${n.running.slice(0, 2).map((x) => `${cut(x.cmd, 46)} (${since(x.since)})`).join(", ")}${n.running.length > 2 ? ` +${n.running.length - 2}` : ""}` : null,
      [n.turn ? `Turn ${n.turn}` : null, n.activeAt ? `active ${ago(n.activeAt)}` : null, n.account ? `account ${n.account}` : null].filter(Boolean).join(" · "),
    ].filter(Boolean);
    return v_flex().absolute().left(r.x * z).top((r.y + r.h) * z + 8).w(300).px(10).py(8).gap(3).rounded(8).border_1().border_color(t.border).bg(t.popover).shadow_lg()
      .child(h_flex().gap(7).items_center()
        .child(programIcon(n.program, 14, t.foreground))
        .child(div().flex_1().min_w(0).truncate().text_size(12.5).font_semibold().text_color(t.foreground).child(n.name))
        .child(h_flex().flex_none().gap(4).items_center().child(statusMark(t, n.status, 7))
          .child(div().text_size(10.5).font_medium().text_color(n.status ? sc : t.muted).child(statusWord(n, f)))))
      .when(Boolean(n.title && n.title !== n.name), (el) => el.child(div().truncate().text_size(11).text_color(t.muted).child(n.title ?? "")))
      .children(rows.map((x) => div().truncate().text_size(10.5).text_color(t.dim).child(x)))
      .when(n.status === "blocked" && Boolean(i.pending), (el) => el.child(div().text_size(11).text_color(t.foreground).child(`? ${cut(String(i.pending), 160)}`)))
      .when(Boolean(said), (el) => el.child(div().text_size(11).line_height(1.4).text_color(t.muted).child(cut(String(said ?? ""), 220))));
  }

  node(t, f, n, r, z, sel, touching, ghost = false) {
    const x = r.x * z, y = r.y * z, w = r.w * z, h = r.h * z;
    const sc = statusColor(t, n.status);
    const on = n.id === sel;
    const faded = sel && !on && !touching.has(n.id);
    const quiet = !n.status || n.status === "idle";
    const tone = cardTone(t, f.look, n, sc);
    const dim = on ? 1 : Math.min(faded ? 0.38 : 1, 1 - fadeOf(n)) * (touching.has(n.id) ? 1 : lookDim(f.look, n));
    const byAccount = f.colorBy === "account";
    const edgeTone = byAccount ? (n.account ? projectColor(t, `acct:${n.account}`) : t.border) : tone.edge;
    const out = [];
    // Waiting for you: a ring that breathes around the card.
    if (n.status === "blocked" && !ghost) {
      const g = clamp(5 * z, 3, 7);
      out.push(this.fx.move(div().id(`ring-${n.id}`)).absolute().left(x - g).top(y - g).w(w + g * 2).h(h + g * 2).rounded(clamp(8 * z, 3, 10) + g).border_2().border_color(t.blocked)
        .loop("opacity", { from: 0.12, to: 1, period: 1600 }));
    }
    // Just pointed at (Herdr showed its terminal): a ring that glows a moment.
    if (f.flash?.id === n.id && !ghost) {
      const g = clamp(6 * z, 4, 9);
      out.push(div().id(`flash-${n.id}`).absolute().left(x - g).top(y - g).w(w + g * 2).h(h + g * 2).rounded(clamp(8 * z, 3, 10) + g).border_2().border_color(t.accent).bg(tint(t.accent, 0.12))
        .loop("opacity", { from: 0.15, to: 1, period: 500 }));
    }
    const at = this.fx.move(div().id(`n-${n.id}`).absolute().left(x).top(y).w(w).h(h));
    const card = (ghost ? this.fx.leave(at) : this.fx.show(at, n.id, dim)).rounded(clamp(8 * z, 3, 10)).overflow_hidden()
      .bg(z < Z_NAMES ? tone.far : t.background)
      .when(f.look !== "classic" && loud(n.status) && !on, (el) => el.border(2))
      .border(on ? 2 : byAccount && n.account ? 2 : 1).border_color(on ? t.accent : edgeTone)
      .when(on, (el) => el.shadow_lg())
      .cursor_pointer()
      // Too small to read: under the pointer it says what it is.
      .when(z < Z_DETAIL && !ghost, (el) => el.on_hover((over) => f.hover(over ? `n:${n.id}` : null, `n:${n.id}`)))
      .on_mouse_down("left", () => { f.itemDown = true; f.cardDown = n.id; })
      .on_click((e, cx) => {
        if (f.dragged || f.swallow) return;
        if (on && e.click_count >= 2) return f.jump();
        f.select(n.id);
      });
    out.push(card.child(this.face(t, f, n, w, h, z, sc)));
    return out;
  }

  // What a card shows, by how much room the zoom gives it.
  face(t, f, n, w, h, z, sc) {
    const fz = clamp(12.5 * z, 11, 13.5);
    // In Calm and Focus, only what is at work or needs you speaks in colour.
    const wc = f.look === "classic" || loud(n.status) || n.status === "waiting" ? sc : t.muted;
    if (z < Z_NAMES) {
      // Far out: its name, as long as there is room for a few letters of it.
      const ink = f.look === "classic" || loud(n.status) ? t.foreground : t.muted;
      if (w >= 54 && h >= 15) {
        return h_flex().size_full().px(3).gap(3).items_center()
          .when(w >= 80, (el) => el.child(programIcon(n.program, clamp(h * 0.45, 9, 14), ink)))
          .child(div().min_w(0).truncate().text_size(10).font_medium().text_color(ink).child(n.name));
      }
      return h_flex().size_full().items_center().justify_center().when(h >= 13, (el) => el.child(programIcon(n.program, clamp(h * 0.7, 8, 18), ink)));
    }
    const word = n.status ? statusWord(n, f, 16) : n.waits?.length ? statusWord(n, f, 16) : n.program?.name || n.kind;
    const badge = workBadge(n);
    if (z < Z_DETAIL) {
      return h_flex().size_full().px(clamp(8 * z, 4, 8)).gap(clamp(8 * z, 4, 8)).items_center()
        .child(programIcon(n.program, clamp(h * 0.42, 11, 20), t.foreground))
        .child(v_flex().flex_1().min_w(0).gap(1)
          .child(h_flex().gap(4).items_center()
            .child(div().min_w(0).truncate().text_size(fz).font_semibold().text_color(t.foreground).child(n.name))
            .when(Boolean(n.account) && w >= 150, (el) => el.child(div().flex_none().px(3).rounded(3).bg(tint(projectColor(t, `acct:${n.account}`), 0.18)).text_size(Math.max(9.5, fz - 3)).text_color(projectColor(t, `acct:${n.account}`)).child(n.account))))
          .when(h >= 32, (el) => el.child(h_flex().gap(4).items_center().child(statusMark(t, n.status, 6))
            .child(div().flex_none().text_size(fz - 1.5).text_color(n.status ? wc : t.dim).child(word))
            .when(Boolean(n.gate) && w >= 150, (el) => el.child(gatePill(t, n.gate, Math.max(9.5, fz - 2.5), w * 0.5)))
            .when(Boolean(n.topic) && w >= 110, (el) => el.child(div().flex_shrink(1).min_w(24).truncate().px(4).rounded(3).bg(edgeColor(t, "telegram")).text_size(Math.max(9.5, fz - 2.5)).font_medium().text_color(t.background)
              .child(`✈ ${n.topic?.name}${n.topic?.stale ? " ?" : ""}`)))
            .when(Boolean(badge) && w >= 150, (el) => el.child(div().min_w(0).truncate().text_size(Math.max(9.5, fz - 2)).text_color(t.dim).child(`· ${badge}`)))
            .when(w >= 80, (el) => el.child(div().flex_1()).children([lastChip(t, n, Math.max(10, fz - 2))].filter(Boolean))))));
    }
    const pad = clamp(9 * z, 7, 12);
    const line = fz * 1.45;
    const rows = [];
    rows.push(h_flex().flex_none().gap(7).items_center()
      .child(programIcon(n.program, fz + 5, t.foreground))
      .child(div().flex_1().min_w(0).truncate().text_size(fz + 1).font_semibold().text_color(t.foreground).child(n.name))
      .child(h_flex().flex_none().gap(5).items_center().h(fz + 7).px(6).rounded(5).bg(f.look === "classic" || loud(n.status) || n.status === "waiting" ? tint(sc, 0.14) : tint(t.foreground, 0.05))
        .child(statusMark(t, n.status, 7))
        .child(div().text_size(fz - 1.5).font_medium().text_color(n.status ? wc : t.muted).child(word))));
    const small = (text, color = t.dim, mono = false) => div().flex_none().truncate().text_size(fz - 1.5).text_color(color).when(mono, (el) => el.font_family(MONO)).child(text);
    if (n.title && n.title !== n.name) rows.push(small(n.title, t.muted));
    const facts = [n.program?.name ?? n.kind, n.turn != null ? `turn ${n.turn}` : null, n.branch ? `⑂ ${n.branch}` : null].filter(Boolean).join(" · ");
    rows.push(h_flex().flex_none().gap(6).items_center().child(div().flex_1().min_w(0).child(small(facts, t.dim, true)))
      .children([lastChip(t, n, Math.max(10.5, fz - 2))].filter(Boolean)));
    // Whose account it spends, and its Telegram topic, as small tags.
    if (n.account || n.topic || n.gate) {
      const pill = (text, color) => div().flex_none().max_w(w * 0.6).truncate().px(5).rounded(4).bg(tint(color, 0.16)).text_size(Math.max(9.5, fz - 2.5)).text_color(color).child(text);
      rows.push(h_flex().flex_none().gap(5).items_center()
        .when(Boolean(n.gate), (el) => el.child(gatePill(t, n.gate, Math.max(9.5, fz - 2.5), w * 0.6)))
        .when(Boolean(n.account), (el) => el.child(pill(n.account, projectColor(t, `acct:${n.account}`))))
        .when(Boolean(n.topic), (el) => el.child(div().flex_none().max_w(w * 0.6).truncate().px(5).rounded(4).bg(edgeColor(t, "telegram")).text_size(Math.max(9.5, fz - 2.5)).font_medium().text_color(t.background)
          .child(`✈ Telegram · ${n.topic?.name}${n.topic?.stale ? " ?" : ""}`))));
    }
    if (z < Z_MORE) {
      if (badge) rows.push(small(badge, t.muted));
      if (h >= pad * 2 + line * (rows.length + 1)) rows.push(small(`${n.short} · ${home(n.cwd)}`, t.dim, true));
      return v_flex().size_full().p(pad).gap(2).children(rows);
    }
    rows.push(small(`${n.short} · ${home(n.cwd)}`, t.dim, true));

    // Closer: the model, who it answers to, what it's asking, its recap.
    const up = n.parent ?? n.spawned;
    const more = [n.model, n.tab && n.tab !== n.name ? `tab ${n.tab}` : null, up ? `reports to ${f.model.nodes.get(up)?.name ?? up} (${up})` : n.parentGone ? `parent ${n.parentGone} gone` : null,
      n.children.length ? `${n.children.length} started` : null].filter(Boolean).join(" · ");
    if (more) rows.push(small(more, t.muted));
    // Its work, the top few by name; the rest are in the inspector.
    const few = (label, list, color) => {
      if (!list.length) return;
      const top = list.slice(0, 3).map((x) => x.name).join(", ");
      rows.push(h_flex().flex_none().gap(6).items_center()
        .child(div().flex_none().px(5).rounded(4).bg(tint(color, 0.16)).text_size(Math.max(9.5, fz - 2.5)).text_color(color).child(label))
        .child(div().min_w(0).truncate().font_family(MONO).text_size(Math.max(9.5, fz - 2)).text_color(t.muted).child(list.length > 3 ? `${top}  and ${list.length - 3} more` : top)));
    };
    few("edited", n.work.changed.filter((x) => x.kind === "edited"), t.working);
    few("new", n.work.changed.filter((x) => x.kind === "new"), t.done);
    few("read", n.work.read, t.dim);
    const i = n.info ?? {};
    if (n.status === "blocked" && i.pending) rows.push(div().flex_none().px(7).py(4).rounded(5).bg(tint(t.blocked, 0.14)).text_size(fz - 1).text_color(t.foreground).child(`? ${i.pending}`));
    const said = i.recap ?? n.note ?? (i.last_prompt ? `› ${i.last_prompt}` : null);
    if (said) rows.push(div().flex_none().max_h(line * 3).overflow_hidden().text_size(fz - 1).line_height(1.4).text_color(t.muted).when(!i.recap, (el) => el.italic()).child(said));
    if (z < Z_TEXT) return v_flex().size_full().p(pad).gap(3).overflow_hidden().children(rows);

    // Closest: the terminal's own text, the end of it.
    const got = f.text.get(n.id);
    const lh = 14;
    const used = pad * 2 + rows.length * (line + 3) + (said ? line * 2 : 0) + 14;
    const fit = Math.max(0, Math.floor((h - used) / lh));
    const lines = got ? got.lines.slice(-fit) : [];
    return v_flex().size_full().p(pad).gap(3).overflow_hidden().children(rows)
      .child(div().flex_none().h(1).mt(3).mb(2).bg(t.border))
      .child(v_flex().flex_1().min_h(0).overflow_hidden().justify_end().font_family(MONO).text_size(10.5).text_color(t.foreground)
        .when(!got, (el) => el.child(div().text_color(t.dim).child("Reading the terminal…")))
        .children(lines.map((l) => div().flex_none().h(lh).whitespace_nowrap().overflow_hidden().child(l || " "))));
  }
}

// ─────────────────────── bar, legend and inspector ───────────────────────

class Hud extends View {
  init() {
    this.scroll = ScrollHandle.new();
    this.seen = "";
  }

  render() {
    const f = S.flow;
    const t = theme();
    if (!f?.model) return div();
    if (checking()) return div().child(TextView.markdown("flow-check", "# Check\n\n- a **list** with `code`"));
    const W = f.size.width, H = f.size.height;
    // Nothing behind a panel should take its presses or its scrolling.
    const solid = (el) => el.on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_scroll_wheel((_e, cx) => cx.stop_propagation());
    const k = { total: 0, working: 0, waiting: 0, blocked: 0, done: 0, idle: 0, other: 0 };
    for (const n of f.model.nodes.values()) (k.total++, k[n.status ?? "other"]++);
    const seg = (id, label, onNow, act) => div().id(id).flex_none().h(24).px(9).flex().items_center().rounded(6).text_size(12).cursor_pointer()
      .when(onNow, (el) => el.bg(t.raised).text_color(t.foreground).font_medium())
      .when(!onNow, (el) => el.text_color(t.muted).hover((s) => s.bg(t.hover)))
      .on_click(() => (act(), f.poke())).child(label);
    // On macOS, with the layout drawing its own title bar, the window's
    // buttons sit over the top left: the bar starts past them, as the tab bar does.
    const win = appWindow(), lights = appLayout()?.traffic_lights;
    // Not when the layout says something else has that corner (`lights: false`).
    const inset = f.lights !== false && win?.platform === "macos" && win.titlebar === "none" && !win.fullscreen ? ((lights?.[0] ?? 12) + 64) / (Number(settings()?.zoom) || 1) : 14;
    // A narrow bar (the map beside a terminal) says the same in fewer words.
    const tight = W < 1320, tiny = W < 1000;
    const bar = solid(h_flex().id("flow-bar").absolute().left(0).top(0).w(W).h(BAR).pl(inset).pr(14).gap(tight ? 6 : 12).items_center().overflow_hidden().bg(t.chrome).border_b_1().border_color(t.border))
      .child(div().flex_none().text_size(14).font_semibold().text_color(t.foreground).child("Flow"))
      .when(!tight, (el) => el.child(div().flex_none().text_size(12).text_color(t.muted).child(`${machines().length} machines · ${k.total} sessions`)))
      .when(!tiny, (el) => el.children(counts(t, k, 13)))
      .children(f.gateHosts().map(([m, hg]) => {
        const hc = hostColor(t, hg);
        const open = f.pop?.kind === "gate" && f.pop.machine === m;
        return div().id(`bg-${m ?? ""}`).flex_none().h(22).px(7).flex().items_center().rounded(5).bg(tint(hc, open ? 0.3 : 0.14)).text_size(11).text_color(hc).cursor_pointer()
          .hover((s) => s.bg(tint(hc, 0.26)))
          .on_mouse_down("left", (e, cx) => { cx.stop_propagation(); f.openGate(m, e, cx); })
          .child(`${machineName(m)} · ${tiny ? `heavy ${hg.heavy}/${hg.H}${hg.wait ? ` · ${hg.wait} waiting` : ""}` : hg.text}`);
      }))
      .when(f.troubles().length > 0 && !tight, (el) => el.child(div().min_w(0).truncate().text_size(11).text_color(t.dim).child(f.troubles().join(" · "))))
      .child(div().flex_1())
      .child(h_flex().flex_none().gap(2).p(2).rounded(8).bg(t.background)
        .child(seg("g-machine", tight ? "Machine" : "By machine", f.grouping === "machine", () => f.group("machine")))
        .child(seg("g-project", tight ? "Project" : "By project", f.grouping === "project", () => f.group("project"))))
      .child(seg("b-look", tight ? LOOK_NAME[f.look] : `Look: ${LOOK_NAME[f.look]}`, false, () => f.cycleLook()))
      .child(seg("b-color", tight ? (f.colorBy === "account" ? "Account" : "State") : f.colorBy === "account" ? "Colour: account" : "Colour: state", f.colorBy === "account", () => f.toggleColor()))
      .child(h_flex().flex_none().gap(2).p(2).rounded(8).bg(t.background)
        .when(!tight, (el) => el.child(div().flex_none().px(6).text_size(11).text_color(t.dim).child("Lines")))
        .child(seg("b-msgs", "Messages", f.show.msgs, () => f.toggleShow("msgs")))
        .child(seg("b-hours", f.msgHours === 0 ? "all" : f.msgHours === 1 ? "1h" : f.msgHours === 24 ? "24h" : "7d", false, () => f.cycleHours()))
        .child(seg("b-info", "Mentions", f.show.info, () => f.toggleShow("info")))
        .child(seg("b-deps", "Files", f.show.files, () => f.toggleShow("files")))
        .child(seg("b-tg", "Telegram", f.show.tg, () => f.toggleShow("tg"))))
      .child(seg("b-fit", "Fit", false, () => f.fit()))
      .when(!tiny, (el) => el.child(div().flex_none().w(tight ? 34 : 44).text_size(12).text_color(t.muted).child(`${Math.round(f.v.z * 100)}%`)))
      .child(seg("b-legend", "Legend", f.legend, () => f.toggleLegend()))
      .child(seg("b-close", f.docked ? "Back" : "Close", false, () => f.close()));
    const out = [bar];
    if (f.legend) out.push(this.legend(t, f, solid, W, H));
    if (f.pop) out.push(this.popup(t, f, solid, W, H));
    if (f.carry) out.push(this.carried(t, f, W, H));
    const n = f.sel ? f.model.nodes.get(f.sel) : null;
    const file = f.current()?.file;
    if (file) out.push(this.fileInspector(t, f, file, solid, W, H));
    else if (n && !f.docked) out.push(this.inspector(t, f, n, solid, W, H));
    return div().absolute().left(0).top(0).w(W).h(0).children(out);
  }

  // A card being carried toward the terminal: its address follows the
  // pointer, and says where letting go puts it.
  carried(t, f, W, H) {
    const n = f.model.nodes.get(f.carry.id);
    const out = f.carry.x < 0 && f.docked, to = f.carry.to;
    const text = out ? `Let go to type ${n?.id ?? ""} in the terminal`
      : to?.space ? `Let go to move ${n?.name ?? ""}'s tab to ${to.spaceName}`
      : to?.err ? `${n?.name ?? ""} · ${to.err}`
      : `${n?.name ?? ""} · ${f.docked ? "drop in the terminal to type its address, or on another space to move it" : "drop on another space to move it"}`;
    const hot = out || Boolean(to?.space);
    return h_flex().absolute().left(out ? 6 : clamp(f.carry.x + 12, 6, W - 340)).top(clamp(f.carry.y + 12, BAR + 4, H - 40)).h(26).px(9).gap(6).items_center().rounded(7)
      .border_1().border_color(hot ? t.accent : t.border).bg(hot ? tint(t.accent, 0.22) : t.popover).shadow_lg()
      .text_size(12).text_color(t.foreground).child(text);
  }

  // The right-click menu and its small forms.
  popup(t, f, solid, W, H) {
    const p = f.pop;
    if (p.kind === "gate") return this.gatePop(t, f, solid, W, H, p);
    const w = p.kind === "menu" ? 300 : 380;
    const x = clamp(p.x, 8, Math.max(8, W - w - 8)), y = clamp(p.y, BAR + 4, Math.max(BAR + 4, H - 260));
    const box = solid(v_flex().id("flow-pop").absolute().left(x).top(y).w(w).p(p.kind === "menu" ? 5 : 14).gap(p.kind === "menu" ? 1 : 8).rounded(10).border_1().border_color(t.border).bg(t.popover).shadow_lg());
    if (p.kind === "menu") {
      return box.children(p.items.map((it, i) => it.note
        ? div().px(9).py(5).truncate().text_size(11).text_color(t.dim).child(it.label)
        : h_flex().id(`pm-${i}`).h(28).px(9).items_center().rounded(6).cursor_pointer().text_size(12.5).text_color(it.danger ? t.blocked : t.foreground)
          .hover((s) => s.bg(t.hover)).on_click((_e, cx) => { it.act(); cx.notify(); }).child(div().truncate().child(it.label))));
    }
    const button = (id, text, primary, act, color) => h_flex().id(id).h(30).px(13).items_center().rounded(7).cursor_pointer()
      .border_1().border_color(primary ? color ?? t.solid : t.input).bg(primary ? color ?? t.solid : t.raised)
      .text_color(primary ? t.solid_foreground ?? t.background : t.foreground).text_size(12.5).font_medium().hover((s) => s.opacity(0.88)).on_click(act).child(text);
    const title = (text) => div().text_size(14).font_semibold().text_color(t.foreground).child(text);
    const small = (text, color = t.dim) => div().text_size(11.5).text_color(color).child(text);
    const field = () => Input.new(f.inp).h(34).px(10).rounded(8).border_1().border_color(t.accent).bg(t.background).text_size(12.8).text_color(t.foreground);
    const cancel = button("pf-cancel", "Cancel", false, (_e, cx) => { f.closePop(); cx.notify(); });
    if (p.kind === "new") {
      const seg = (id, label, v) => h_flex().id(id).h(28).px(12).items_center().rounded(6).cursor_pointer().text_size(12.5)
        .when(p.provider === v, (el) => el.bg(t.raised).text_color(t.foreground).font_medium())
        .when(p.provider !== v, (el) => el.text_color(t.muted).hover((s) => s.bg(t.hover)))
        .on_click((_e, cx) => { p.provider = v; f.refresh(); cx.notify(); }).child(label);
      return box.child(title("New session"))
        .child(small([p.place.spaceName, machineName(p.place.machine)].filter(Boolean).join(" · ")))
        .child(h_flex().gap(2).p(2).rounded(8).bg(t.background).child(seg("pv-claude", "Claude", "claude")).child(seg("pv-codex", "Codex", "codex")))
        .child(small("Name (optional)"))
        .child(field())
        .child(small("Folder"))
        .child(Input.new(f.dir).h(34).px(10).rounded(8).border_1().border_color(t.input).bg(t.background).font_family(MONO).text_size(12).text_color(t.foreground))
        .when(Boolean(p.note), (el) => el.child(small(p.note ?? "", t.muted)))
        .child(h_flex().pt(4).gap(8).justify_end().child(cancel).child(button("pf-go", "Start  ⏎", true, (_e, cx) => f.popSubmit(cx))));
    }
    if (p.kind === "rename") {
      return box.child(title(`Rename ${p.node.name}`))
        .child(small(`${p.node.id} · its tab${panes().filter((x) => x.tab === panes().find((y) => y.terminal === p.node.id)?.tab).length > 1 ? " pane" : ""} and its card take the name`))
        .child(field())
        .child(h_flex().pt(4).gap(8).justify_end().child(cancel).child(button("pf-go", "Rename  ⏎", true, (_e, cx) => f.popSubmit(cx))));
    }
    const n = p.node;
    return box.child(title(`Close ${n.name}?`))
      .child(small(`${n.id} · its program is ended and its pane closed.${n.status === "working" ? " It is working right now." : ""}${n.topic ? " Its Telegram topic stays: use end-session in the session to remove that too." : ""}`, t.muted))
      .child(h_flex().pt(4).gap(8).justify_end().child(cancel).child(button("pf-go", "Close  ⏎", true, (_e, cx) => f.closeSession(n, cx), t.blocked)));
  }

  // A host's resource gate, opened from its chip in the bar: its numbers,
  // then every slot and queue entry with the session that holds it. A
  // session on the map is a button that takes you to it.
  gatePop(t, f, solid, W, H, p) {
    const g = f.extra?.gate?.[p.machine ?? ""], h = hostGate(f, p.machine);
    const w = 460, x = clamp(p.x - 40, 8, Math.max(8, W - w - 8));
    const box = solid(v_flex().id("flow-gate").absolute().left(x).top(BAR + 4).w(w).max_h(H - BAR - 16).overflow_hidden().p(12).gap(6).rounded(10)
      .border_1().border_color(t.border).bg(t.popover).shadow_lg());
    if (!g || !h) return box.child(div().text_size(12).text_color(t.muted).child("This host's gate has not answered."));
    const small = (text, color = t.dim) => div().text_size(11).text_color(color).child(text);
    const owner = (tid) => f.gateOwner(p.machine, tid);
    const order = (l) => (l.pool === "heavy" ? 0 : l.pool === "job" ? 1 : 2);
    const leases = [...g.leases].sort((a, b) => order(a) - order(b) || (Number(a.started) || 0) - (Number(b.started) || 0));
    const row = (l, i) => {
      const waits = l.pool.startsWith("wait:");
      const c = waits ? statusColor(t, "waiting") : t.working;
      const n = l.terminal ? owner(l.terminal) : null;
      const own = n && n.short === l.terminal;
      return v_flex().id(`gl-${i}`).px(8).py(6).gap(2).rounded(7).bg(t.background)
        .when(Boolean(n), (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => { f.goTo(n.id); cx.notify(); }))
        .child(h_flex().gap(7).items_center()
          .child(div().flex_none().px(5).rounded(4).bg(tint(c, 0.16)).text_size(10.5).font_medium().text_color(c)
            .child(waits ? `waiting · ${l.pool.slice(5)}` : `${l.pool} ${l.slot ?? ""}`))
          .child(div().flex_1().min_w(0).truncate().text_size(12.5).font_medium().text_color(n ? t.foreground : t.muted)
            .child(n ? n.name : `${l.terminal ?? "no terminal"}${l.name ? ` · ${l.name}` : ""}`))
          .when(Boolean(n) && !own, (el) => el.child(div().flex_none().max_w(150).truncate().text_size(10.5).text_color(t.dim).child(`via ${l.terminal}${l.name ? ` ${l.name}` : ""}`)))
          .child(div().flex_none().text_size(11).text_color(t.dim).child(since((Number(l.started) || 0) * 1000)))
          .when(Boolean(n), (el) => el.child(div().flex_none().text_size(11).text_color(t.accent).child("Go ›"))))
        .child(div().truncate().font_family(MONO).text_size(10.5).text_color(t.muted).child(l.command ?? ""));
    };
    return box
      .child(h_flex().gap(8).items_center()
        .child(div().text_size(14).font_semibold().text_color(t.foreground).child(`Resource gate · ${machineName(p.machine)}`))
        .child(div().flex_1())
        .child(div().id("gate-x").px(6).rounded(5).cursor_pointer().text_size(13).text_color(t.muted).hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => { f.closePop(); cx.notify(); }).child("×")))
      .child(small(h.text, hostColor(t, h)))
      .child(small(`CPU pressure ${g.cpu_pressure_pct ?? "n/a"}${g.cpu_pressure_pct != null ? "%" : ""} · load ${g.load1} on ${g.cpus} CPUs · memory free ${Math.round(g.mem_available_pct)}% · disk ${Math.round(g.disk_used_pct)}% used`))
      .child(small(h.spawnText, h.off || h.spawnOver?.length ? t.blocked : t.dim))
      .children((h.spawnOver ?? []).map((x) => small(`Worker start: ${x}`, t.blocked)))
      .children(h.over.map((x) => small(`Heavy work: ${x}`, t.blocked)))
      .when(h.off, (el) => el.child(small(`Gate off${typeof g.off === "string" ? `: ${g.off}` : ""}`, t.blocked)))
      .child(div().h(2))
      .children(leases.length ? leases.map(row) : [small("Nothing holds or waits for a slot.")]);
  }

  // A strip along the bottom: what the marks and lines mean, and the keys.
  legend(t, f, solid, W, H) {
    const item = (mark, text) => h_flex().flex_none().gap(6).items_center().child(mark).child(div().text_size(11.5).text_color(t.muted).child(text));
    const sample = (kind, color) => {
      const p = PathBuilder.stroke(EDGE[kind].width + 0.5).move_to(0, 4).line_to(28, 4);
      return div().flex_none().relative().w(28).h(8).child(window.paint_path((EDGE[kind].dash ? p.dash_array(EDGE[kind].dash) : p).build(), color).absolute().left(0).top(0).size_full());
    };
    const key = (keys, what) => h_flex().flex_none().gap(5).items_center()
      .child(div().flex_none().px(5).h(17).flex().items_center().rounded(4).border_1().border_color(t.border).font_family(MONO).text_size(10).text_color(t.foreground).child(keys))
      .child(div().text_size(11).text_color(t.dim).child(what));
    return solid(v_flex().id("flow-legend").absolute().left(0).top(H - FOOT).w(W).h(FOOT).px(14).py(7).gap(6).justify_center().bg(t.chrome).border_t_1().border_color(t.border).overflow_hidden())
      .child(h_flex().gap(18).items_center()
        .child(item(statusMark(t, "working", 9), "Working: arc turns, its lines glow and fade"))
        .child(item(statusMark(t, "waiting", 9), "Waiting for a gate slot: still, paused"))
        .child(item(statusMark(t, "blocked", 9), "Needs you: ring breathes"))
        .child(item(statusMark(t, "done", 9), "Done, not looked at"))
        .child(item(statusMark(t, "idle", 9), "Idle"))
        .child(div().w(1).h(14).bg(t.border))
        .child(item(div().w(14).h(9).rounded(2).border_1().border_color(t.muted).opacity(0.62), "Quiet: fades a little"))
        .child(item(div().px(4).rounded(3).bg(tint(t.accent, 0.18)).text_size(9.5).text_color(t.accent).child("Demo"), "Account"))
        .child(div().text_size(11).text_color(t.dim).child("Quiet by default: only reports-to and overlaps; the rest shows for the selected agent, or with the Lines buttons. Hover a line to see what it is.")))
      .child(h_flex().gap(16).items_center()
        .child(item(sample("reports", t.working), "Reports to: who it last answered, else who started it"))
        .child(item(sample("spawned", t.muted), "Started by, when it reports elsewhere"))
        .child(item(sample("info", t.accent), "Named in its task"))
        .child(item(sample("sent", edgeColor(t, "sent")), "Messages (m; w: how far back), thicker with more:"))
        .children([1, 5, 20].map((n) => h_flex().flex_none().gap(4).items_center()
          .child(div().flex_none().w(22).h(msgWidth(n)).rounded(1).bg(edgeColor(t, "sent")))
          .child(div().text_size(11).text_color(t.muted).child(n === 20 ? "20+" : String(n)))))
        .child(item(sample("overlap", edgeColor(t, "overlap")), "Overlap"))
        .child(item(sample("telegram", edgeColor(t, "telegram")), "Telegram topic"))
        .child(item(sample("depends", t.muted), "A file that is its alone")))
      .child(h_flex().gap(12).items_center()
        .child(key("scroll / drag", "pan")).child(key("pinch  ⌘scroll  + −", "zoom")).child(key("0", "fit"))
        .child(key("← ↑ ↓ →", "select")).child(key("⇧ arrows", "pan")).child(key("⏎", "go to it")).child(key("z", "read its text"))
        .child(key("space", "fold")).child(key("c  e", "fold / open all")).child(key("g", "group")).child(key("v", "open its files")).child(key("r", "rendered / raw file")).child(key("s", "look: calm, focus, classic")).child(key("a", "colour by account")).child(key("m i d t", "lines: messages, mentions, files, telegram")).child(key("w", "message age")).child(key(",  .", "panel narrower / wider")).child(key("l", "legend")).child(key("esc", "back, then close")));
  }

  // The × that puts a panel away.
  closer(t, f, id) {
    return div().id(id).flex_none().w(22).h(22).flex().items_center().justify_center().rounded(5).text_size(15).text_color(t.muted).cursor_pointer()
      .hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click(() => (f.back(), f.poke())).child("×");
  }

  // A file's own panel: what it is, who reads it, and its text.
  fileInspector(t, f, file, solid, W, H) {
    const w = f.panel;
    const got = f.fileBody(file);
    const fact = (label, value, mono = false) => value ? h_flex().gap(8).items_start()
      .child(div().flex_none().w(74).text_size(11).text_color(t.dim).child(label))
      .child(div().flex_1().min_w(0).text_size(11.5).text_color(t.muted).when(mono, (el) => el.font_family(MONO).text_size(10.5)).child(String(value))) : null;
    const others = file.paths.filter((p) => p !== file.real);
    const facts = [
      fact("Folder", file.where && file.where !== file.name ? file.where : null, true),
      fact("Kind", { edited: `Edited by this session${file.count ? ` (${file.count} edits in its transcript)` : ""}${file.git ? ", not committed" : ""}`,
        new: `Created by this session${file.git ? ", not committed" : ""}`, read: `Read by this session (${file.count} reads in its transcript)`, user: "User-level: every session of this agent on this machine reads it", nested: "Nested: read by sessions working below its folder", repo: "At the top of the repo: shared by every session in it",
        task: "Named in the task this session was started with", touched: `The session's transcript names it in ${file.count} file-tool calls` }[file.scope]),
      fact("Machine", machineName(file.machine)),
      fact("File", home(file.real), true),
      fact("Linked as", others.map(home).join(", "), true),
      fact(file.shared ? "Shared by" : "Specific to", file.users.map((id) => `${f.model.nodes.get(id)?.name ?? id} (${id})`).join(", ")),
    ].filter(Boolean);
    const button = (id, label, act, primary) => div().id(id).flex_1().h(26).flex().items_center().justify_center().rounded(6).text_size(12).cursor_pointer()
      .when(primary, (el) => el.bg(t.solid ?? t.accent).text_color(t.solid_foreground ?? t.accent_foreground).font_medium().hover((s) => s.opacity(0.85)))
      .when(!primary, (el) => el.border_1().border_color(t.border).text_color(t.foreground).hover((s) => s.bg(t.hover)))
      .on_click(() => (act(), f.poke())).child(label);
    return solid(v_flex().id("flow-file").absolute().left(W - w - 12).top(BAR + 12).w(w).h(H - BAR - 24 - (f.legend ? FOOT : 0)).p(14).gap(8).rounded(10).border_1().border_color(t.border).bg(t.popover).shadow_lg().overflow_hidden())
      .child(this.grip(t, f, H - BAR - 24 - (f.legend ? FOOT : 0)))
      .child(h_flex().flex_none().gap(8).items_center()
        .child(icon("file", t.foreground, 16))
        .child(div().flex_1().min_w(0).truncate().font_family(MONO).text_size(13).font_semibold().text_color(t.foreground).child(file.name))
        .when(Boolean(SCOPE[file.scope]), (el) => el.child(div().flex_none().h(20).px(7).flex().items_center().rounded(5).bg(tint(t.accent, 0.14)).text_size(11).text_color(t.accent).child(SCOPE[file.scope])))
        .child(this.closer(t, f, "fi-x")))
      .when(file.also.length > 0, (el) => el.child(div().flex_none().text_size(12).text_color(t.muted).child(`Same file as ${file.also.join(", ")} (a link)`)))
      .child(v_flex().flex_none().gap(3).children(facts))
      .when(Boolean(got?.cut), (el) => el.child(div().flex_none().px(8).py(5).rounded(6).bg(tint(t.blocked, 0.14)).text_size(11.5).text_color(t.foreground).child(got.cut)))
      .child(f.fileView(t, file, got, "side", 10.5))
      .child(h_flex().flex_none().gap(8)
        .child(button("fi-zoom", "Zoom to it  z", () => f.deep(), true))
        .child(button("fi-render", f.rendered ? "Raw  r" : "Rendered  r", () => f.toggleRender(), false))
        .child(button("fi-next", "Next file  v", () => f.nextFile(), false))
        .child(button("fi-back", "Back", () => f.openFile(null), false)));
  }

  // The chosen session's panel: mostly its console, live. Everything else
  // about it is in sections that stay shut until asked for.
  inspector(t, f, n, solid, W, H, strip = false) {
    const w = f.panel;
    const sc = statusColor(t, n.status);
    const i = n.info ?? {};
    const fact = (label, value, mono = false) => value ? h_flex().gap(8).items_start()
      .child(div().flex_none().w(74).text_size(11).text_color(t.dim).child(label))
      .child(div().flex_1().min_w(0).text_size(11.5).text_color(t.muted).when(mono, (el) => el.font_family(MONO).text_size(10.5)).child(String(value))) : null;
    const name = (id) => `${f.model.nodes.get(id)?.name ?? id} (${id})`;
    const edges = f.model.edges.filter((e) => e.from === n.id || e.to === n.id);
    const kids = edges.filter((e) => e.to === n.id && (e.kind === "reports" || e.kind === "spawned")).map((e) => name(e.from));
    const link = (id, label, url) => div().id(id).flex_none().text_size(11.5).text_color(t.accent).cursor_pointer().hover((s) => s.underline()).on_click((_e, cx) => cx.open_url(url)).child(label);
    const named = edges.filter((e) => e.kind === "info").map((e) => (e.from === n.id ? `→ ${name(e.to)}` : `← ${name(e.from)}`));
    const c = f.model.containers.get(n.container);
    const got = f.text.get(n.id);
    const said = i.recap ?? n.note ?? null;
    const rows = (list) => { const r = list.filter(Boolean); return r.length ? v_flex().flex_none().gap(3).children(r) : null; };
    const listing = (id, title, list) => {
      if (!list.length) return null;
      const all = f.expanded.has(`${n.id}|${id}`);
      const shown = all ? list.slice(0, 40) : list.slice(0, 6);
      return v_flex().flex_none().gap(2)
        .child(div().text_size(11).text_color(t.dim).child(`${title} (${list.length})`))
        .children(shown.map((x, k) => h_flex().id(`w-${id}-${k}`).gap(6).items_center().px(4).h(18).rounded(4).cursor_pointer().hover((s) => s.bg(t.hover))
          .on_click(() => (f.openLoose(x), f.poke()))
          .child(div().flex_none().w(40).text_size(10).text_color(x.kind === "new" ? t.done : x.kind === "edited" ? t.working : t.dim).child(x.kind))
          .child(div().flex_1().min_w(0).truncate().font_family(MONO).text_size(10.5).text_color(t.muted).child(x.where))
          .when(x.count > 0, (el) => el.child(div().flex_none().text_size(10).text_color(t.dim).child(`×${x.count}`)))))
        .when(list.length > 6, (el) => el.child(div().id(`w-${id}-more`).px(4).text_size(11).text_color(t.accent).cursor_pointer().hover((s) => s.underline())
          .on_click(() => (f.expand(`${n.id}|${id}`), f.poke())).child(all ? "show fewer" : `and ${list.length - 6} more`)));
    };
    const sent = f.model.edges.filter((e) => e.kind === "sent" && e.from === n.id), received = f.model.edges.filter((e) => e.kind === "sent" && e.to === n.id);
    const text = (x, italic = false) => x ? div().flex_none().text_size(12).line_height(1.45).text_color(t.muted).when(italic, (el) => el.italic()).child(x) : null;
    // The sections: a name, a short count, and what is inside (null: nothing to show).
    const sections = [
      ["facts", "Facts", "", rows([
        fact("Title", n.title && n.title !== n.name ? n.title : null),
        fact("Address", n.id, true),
        fact("Program", [n.program?.name ?? n.kind, n.model].filter(Boolean).join(" · ")),
        fact("Turn", n.turn),
        fact("Space · tab", [n.project, n.tab].filter(Boolean).join(" · ")),
        fact("Folder", home(n.cwd), true),
        fact(c?.kind === "worktree" ? "Worktree" : "Repo", c && c.kind !== "folder" ? `${c.label}${c.worktree ? ` (of ${c.worktree})` : ""}${n.branch ? ` ⑂ ${n.branch}` : ""}` : null),
        fact("Active", n.activeAt ? ago(n.activeAt) : null),
        ...(n.gate?.holds ?? []).map((x) => fact("Gate slot", `${x.pool} slot ${x.slot ?? ""} · for ${since(x.since)} · ${x.cmd}`)),
        ...(n.gate?.waits ?? []).map((x) => fact("Gate queue", `waiting for a ${x.pool} slot · for ${since(x.since)} · ${x.cmd}`)),
        ...(n.waits ?? []).map((w) => fact("Waiting on", `${w.on ? name(w.on) : "its helpers"} · for ${since(w.since)} · it is running hc wait`)),
        ...(n.running ?? []).slice(0, 6).map((x) => fact("Still running", `${x.cmd} · for ${since(x.since)}`)),
        fact("Reports to", n.parent ? `${name(n.parent)} · ${{ messages: "from its messages", label: "by its reports-to label", successor: "its starter's successor", inherited: "its starter ended", start: "started it" }[n.via] ?? ""}${n.bornTo && n.bornTo !== n.parent ? ` · started by ${n.bornTo}` : ""}` : n.parentGone ? `${n.parentGone} (gone)` : null),
        fact("Started by", !n.parent && n.spawnedRef ? (n.spawned ? name(n.spawned) : `${n.spawnedRef} (gone)`) : null),
        fact("Started", kids.join(", ")),
        fact("Named", named.join(", ")),
      ])],
      ["account", "Account", n.account ?? "", n.account ? rows([fact("Account", n.account), f.limitsURL && link("i-limits", `${n.account} account: limits dashboard ↗`, f.limitsURL)]) : null],
      ["telegram", "Telegram", "", n.topic ? rows([
        fact("Topic", `${n.topic.name}${n.topic.stale ? " (the link is older than this terminal: it may belong to an earlier one at this address)" : ""}`),
        link("i-topic", "Open Telegram topic ↗", n.topic?.url ?? "")]) : null],
      ["files", "Files", String(n.work.changed.length + n.work.read.length || ""), rows([
        fact("Its own", (c?.files ?? []).filter((x) => n.files.includes(x.key)).map((x) => `${x.label} [${x.tag}]`).join(", "), true),
        fact("Shared", n.sharedFiles.map((x) => x.label).join(", "), true),
        listing("ch", "Changed", n.work.changed), listing("rd", "Read", n.work.read)])],
      ["messages", "Messages", String(sent.reduce((a, e) => a + e.count, 0) + received.reduce((a, e) => a + e.count, 0) || ""), rows([
        fact("Sent", sent.map((e) => `${name(e.to)} ×${e.count}, last ${ago(e.last)}`).join("; ")),
        fact("Received", received.map((e) => `${name(e.from)} ×${e.count}, last ${ago(e.last)}`).join("; "))])],
      ["lost", "Not drawn", String(n.lost.size || ""), rows([fact("Not drawn", [...n.lost].map(([k, c]) => `${c} ${k} (ended, or the address was someone else's then)`).join("; "))])],
      ["recap", "Recap", "", rows([text(said), text(i.last_prompt ? `› ${i.last_prompt}` : null, true)])],
      ["overlap", "Overlap", String(n.overlaps.length || ""), n.overlaps.length ? rows(n.overlaps.slice(0, 8).map((x) => div().text_size(11.5).text_color(t.foreground).child(x))) : null],
    ].filter((x) => x[3]);
    const tab = ([id, label, count]) => {
      const on = f.open.has(id), warn = id === "overlap";
      return h_flex().id(`s-${id}`).flex_none().h(20).px(6).gap(4).items_center().rounded(5).cursor_pointer()
        .when(on, (el) => el.bg(t.raised)).when(!on, (el) => el.hover((s) => s.bg(t.hover)))
        .on_click(() => (f.section(id), f.poke()))
        .child(icon(on ? "chevron-down" : "chevron-right", t.dim, 9))
        .child(div().text_size(11).text_color(warn ? edgeColor(t, "overlap") : on ? t.foreground : t.muted).child(label))
        .when(Boolean(count), (el) => el.child(div().text_size(10).text_color(t.dim).child(count)));
    };
    const open = sections.filter((x) => f.open.has(x[0]));
    const panelH = H - BAR - 24 - (f.legend ? FOOT : 0);
    if (strip) {
      const small = (id, label, act, primary) => div().id(id).flex_none().h(22).px(8).flex().items_center().rounded(5).text_size(11.5).cursor_pointer()
        .when(primary, (el) => el.bg(t.solid ?? t.accent).text_color(t.solid_foreground ?? t.accent_foreground).font_medium().hover((s) => s.opacity(0.85)))
        .when(!primary, (el) => el.border_1().border_color(t.border).text_color(t.foreground).hover((s) => s.bg(t.hover)))
        .on_click(() => (act(), f.poke())).child(label);
      // At the window's top left, its first line starts past the window's buttons.
      const win = appWindow();
      const past = this.lights && win?.platform === "macos" && win.titlebar === "none" && !win.fullscreen ? ((appLayout()?.traffic_lights?.[0] ?? 12) + 64) / (Number(settings()?.zoom) || 1) - 10 : 0;
      return v_flex().size_full().px(10).py(7).gap(5).overflow_hidden()
        .child(h_flex().flex_none().pl(past).gap(7).items_center()
          .child(programIcon(n.program, 16, t.foreground))
          .child(div().flex_shrink(1).min_w(0).truncate().text_size(13.5).font_semibold().text_color(t.foreground).child(n.name))
          .child(h_flex().flex_none().gap(5).items_center().h(18).px(6).rounded(5).bg(tint(sc, 0.14)).child(statusMark(t, n.status, 7))
            .child(div().text_size(10.5).font_medium().text_color(n.status ? sc : t.muted).child(statusWord(n, f))))
          .child(div().flex_shrink(1).min_w(0).truncate().text_size(11).text_color(t.dim).child(`${machineName(n.machine)} · ${n.short}`))
          .child(div().flex_1())
          .child(small("i-go", "Type in it  ⏎", () => f.jump(), true))
          .when(n.files.length + n.sharedFiles.length > 0, (el) => el.child(small("i-files", "Files  v", () => f.nextFile(), false))))
        .when(n.status === "blocked" && Boolean(i.pending), (el) => el.child(div().flex_none().h(28).overflow_hidden().truncate().px(8).py(5).rounded(6).bg(tint(t.blocked, 0.14)).text_size(12).text_color(t.foreground).child(`? ${i.pending}`)))
        .child(h_flex().flex_none().flex_wrap().gap(2).children(sections.map(tab)))
        .when(open.length > 0, (el) => el.child(v_flex().id("i-sections").flex_1().min_h(0).overflow_y_scrollbar().gap(8).p(8).rounded(6).border_1().border_color(t.border)
          .children(open.map(([, label, , body]) => v_flex().flex_none().gap(4).child(div().text_size(10.5).font_semibold().text_color(t.dim).child(label)).child(body)))));
    }
    // The console: the end of the terminal's text, kept at the bottom as it
    // grows unless you have scrolled up to read.
    // Its rows are joined back into paragraphs and wrapped by the app to the
    // panel's width, so dragging the edge re-wraps them.
    const lines = got ? got.paras ?? paragraphs(got.lines, got.cols) : [];
    if (this.shown !== n.id) (this.shown = n.id), (f.follow = true);
    const seen = `${n.id}|${got?.at ?? 0}|${lines.length}|${w}`;
    if (seen !== this.seen && f.follow && lines.length) this.scroll.scroll_to_item(lines.length - 1);
    this.seen = seen;
    const small = (id, label, act, primary) => div().id(id).flex_none().h(22).px(8).flex().items_center().rounded(5).text_size(11.5).cursor_pointer()
      .when(primary, (el) => el.bg(t.solid ?? t.accent).text_color(t.solid_foreground ?? t.accent_foreground).font_medium().hover((s) => s.opacity(0.85)))
      .when(!primary, (el) => el.border_1().border_color(t.border).text_color(t.foreground).hover((s) => s.bg(t.hover)))
      .on_click(() => (act(), f.poke())).child(label);
    return solid(v_flex().id("flow-inspector").absolute().left(W - w - 12).top(BAR + 12).w(w).h(panelH).p(10).gap(6).rounded(10).border_1().border_color(t.border).bg(t.popover).shadow_lg().overflow_hidden())
      .child(this.grip(t, f, panelH))
      .child(h_flex().flex_none().gap(7).items_center()
        .child(programIcon(n.program, 16, t.foreground))
        .child(div().flex_shrink(1).min_w(0).truncate().text_size(13.5).font_semibold().text_color(t.foreground).child(n.name))
        .child(h_flex().flex_none().gap(5).items_center().h(18).px(6).rounded(5).bg(tint(sc, 0.14)).child(statusMark(t, n.status, 7))
          .child(div().text_size(10.5).font_medium().text_color(n.status ? sc : t.muted).child(statusWord(n, f))))
        .child(div().flex_none().text_size(11).text_color(t.dim).child(`${machineName(n.machine)} · ${n.short}`))
        .child(div().flex_1())
        .child(small("i-go", "Go to it  ⏎", () => f.jump(), true))
        .child(small("i-read", "Zoom  z", () => f.deep(), false))
        .when(n.files.length + n.sharedFiles.length > 0, (el) => el.child(small("i-files", "Files  v", () => f.nextFile(), false)))
        .child(this.closer(t, f, "i-x")))
      .when(n.status === "blocked" && Boolean(i.pending), (el) => el.child(div().flex_none().max_h(54).overflow_hidden().px(8).py(5).rounded(6).bg(tint(t.blocked, 0.14)).text_size(12).text_color(t.foreground).child(`? ${i.pending}`)))
      .child(h_flex().flex_none().flex_wrap().gap(2).children(sections.map(tab)))
      .when(open.length > 0, (el) => el.child(v_flex().id("i-sections").flex_none().max_h(Math.round(panelH * 0.42)).overflow_y_scrollbar().gap(8).p(8).rounded(6).border_1().border_color(t.border)
        .children(open.map(([, label, , body]) => v_flex().flex_none().gap(4).child(div().text_size(10.5).font_semibold().text_color(t.dim).child(label)).child(body)))))
      .child(v_flex().id("i-console").flex_1().min_h(80).overflow_y_scrollbar().track_scroll(this.scroll).p(8).rounded(6).bg(t.background).font_family(MONO).text_size(11).text_color(t.foreground)
        .on_scroll_wheel((e) => {
          // Scrolling up lets go of the bottom; coming back down to it takes hold again.
          const dy = e.delta?.y ?? e.delta_lines?.y ?? 0;
          if (dy > 0) f.follow = false;
          else if (dy < 0) f.follow = this.scroll.offset().y + this.scroll.viewport_size().height >= this.scroll.content_size().height - 40;
        })
        .when(!got, (el) => el.child(div().text_color(t.dim).child("Reading the terminal…")))
        .children(lines.map((p) => p.rule || !(p.hang || p.text)
          ? div().flex_none().h(15).w_full().overflow_hidden().whitespace_nowrap().child(p.text || " ")
          : h_flex().flex_none().w_full().items_start().line_height("15px")
            .when(Boolean(p.hang), (el) => el.child(div().flex_none().whitespace_nowrap().child(p.hang.replace(/ /g, "\u00a0"))))
            .child(div().flex_1().min_w(0).whitespace_normal().child(p.text || " ")))));
  }

  // The panel's left edge: drag it to make the panel wider or narrower.
  grip(t, f, h) {
    return div().id("i-grip").absolute().left(0).top(0).w(7).h(h).cursor_col_resize().hover((s) => s.bg(tint(t.accent, 0.35)))
      .when(f.resizing, (el) => el.bg(tint(t.accent, 0.5)))
      .on_mouse_down("left", (_e, cx) => { f.resizing = true; cx.stop_propagation(); });
  }
}

// ───────────────────────────── the view itself ─────────────────────────────

export default class Flow extends View {
  init(_props, cx) {
    // In the Flow layout the map is one block and the chosen session's facts
    // another, above Herdr's own terminal for it. As an overlay it is one view.
    const mine = props() ?? {};
    this.lights = mine.lights; // the layout says whether this block is under the window's buttons
    if (mine.part === "strip") return this.initStrip(cx);
    this.docked = !mine.overlay && !checking();
    // The map block has no props of its own (its kept settings go by mod and
    // props): whether it has the window's top left corner is read off the layout.
    if (this.docked) {
      let at = appLayout();
      while (at?.children?.length) at = at.children[0];
      if (at?.id && at.id !== "flow-map") this.lights = false;
    }
    this.showing = null; // the terminal the layout's terminal block shows now
    S.flow = this;
    const kept = JSON.parse(localStorage.getItem("flow") ?? "{}");
    this.collapsed = new Set(kept.collapsed ?? []);
    this.grouping = kept.grouping === "machine" ? "machine" : "project";
    // What is drawn for every agent, not only the chosen one. All off: quiet.
    this.show = { msgs: false, info: false, files: false, tg: false, ...(kept.show ?? {}) };
    this.msgHours = [1, 24, 168, 0].includes(kept.msgHours) ? kept.msgHours : 24; // 0: all
    this.hovered = null;
    this.panelW = Number(kept.panelW) || 520; // the side panel's width, as dragged
    this.open = new Set(kept.open ?? []); // the panel's sections that are open
    this.follow = true; // the console stays at its end
    this.resizing = false;
    this.pinned = null; // a line whose description stays up: its mark was clicked
    this.bands = new Map(); // how much each pair talks, in steps that hold
    this.glide = null; // a change of arrangement being animated
    this.drawn = null; // what World last drew
    this.routes = [];
    this.chips = [];
    this.touching = new Set();
    this.legend = kept.legend !== false;
    this.raw = { width: 1400, height: 900 }; // as reported: window px
    this.sized = false;
    this.v = { x: 0, y: 0, z: 0.5 };
    this.sel = null;
    this.auto = true;
    this.file = null; // the open file's chip
    this.loose = null; // or an open file that has no chip: one from an agent's work
    this.expanded = new Set();
    this.colorBy = kept.colorBy === "account" ? "account" : "state";
    this.look = LOOKS.includes(kept.look) ? kept.look : "calm";
    this.rendered = kept.rendered !== false;
    this.code = null;
    this.files = new Map(); // what's been read of each file, by machine and real path
    this.extra = { git: {}, user: {}, task: {}, touched: {}, account: {}, msgs: {}, telegram: {}, accounts: {}, recap: {}, gate: {} };
    // The layout starts this view anew each time it opens. What was learned
    // last time (git, messages, files, accounts) is where it starts from, so
    // the first drawing is arranged as the last one was and nothing shuffles
    // a moment later when the same facts are read again.
    try {
      const was = JSON.parse(localStorage.getItem("flow.facts") ?? "null");
      if (was && typeof was === "object") for (const k of Object.keys(was)) if (k !== "accounts" && was[k] && typeof was[k] === "object") this.extra[k] = was[k];
    } catch (_e) {}
    this.born = Date.now();
    this.trouble = {};
    this.text = new Map();
    this.reading = new Set();
    this.rev = 0;
    this.sig = "";
    this.h = cx.focus_handle();
    this.pop = null;
    this.inp = InputState.new({ placeholder: "" });
    this.inp.on("submit", (_e, cx) => this.popSubmit(cx));
    this.inp.on("change", (_e, cx) => cx.notify());
    this.dir = InputState.new({ placeholder: "its home folder" });
    this.dir.on("submit", (_e, cx) => this.popSubmit(cx));
    this.world = cx.new(World, { rev: 0 });
    this.hud = cx.new(Hud, { rev: 0 });
    this.rebuild();
    if (checking()) {
      // The check never opens a file, so the code view is made once here.
      EditorState.new({ language: "js", value: "const a = 1;", readonly: true, soft_wrap: true, font_family: MONO, syntax: { keyword: theme().ansi5 } }).release();
      return;
    }

    this.h.focus();
    cx.timer.after(250, () => this.h.focus());
    if (this.docked) this.dock(cx);
    // Herdr's data changing: looked at often, redrawn only when what's shown changed.
    cx.timer.every(700, (cx) => {
      if (appWindow()?.visible === false) return;
      // The app's own zoom changed: everything is placed again.
      const zoom = Number(settings()?.zoom) || 1;
      if (zoom !== this.zoomSeen) {
        const first = this.zoomSeen == null;
        this.zoomSeen = zoom;
        if (!first) (this.rebuild(), cx.notify());
      }
      if (this.sync()) cx.notify();
    });
    // The terminals' own text, for the chosen one and those read up close.
    cx.timer.every(1500, (cx) => this.readTexts(cx));
    // Git and the instruction files, per machine; Recap's cache, if there is one.
    this.probe(cx);
    this.readRecap(cx);
    this.readAccounts(cx);
    cx.timer.every(60000, (cx) => this.probe(cx));
    cx.timer.every(15000, (cx) => this.readRecap(cx));
    this.readGone(cx);
    cx.timer.every(20000, (cx) => this.readGone(cx));
    this.readProcs(cx);
    cx.timer.every(20000, (cx) => this.readProcs(cx));
    this.readGate(cx);
    cx.timer.every(12000, (cx) => this.readGate(cx));
    // A change being animated needs one more drawing part-way: what is new
    // fades in then. The movement itself is the app's, not this script's.
    cx.spawn(async (cx) => {
      const sleep = (ms) => new Promise((go) => cx.timer.after(ms, go));
      for (;;) {
        // A glide may have begun before this loop did: then there is no waiting.
        if (!this.glide) await new Promise((go) => (this.glideWake = go));
        this.glideWake = null;
        const g = this.glide;
        if (!g) { await sleep(30); continue; }
        // Its clock starts at its first drawing.
        for (let n = 0; this.glide === g && g.t0 == null && n < 20; n++) await sleep(30);
        g.t0 ??= Date.now();
        // One drawing when what is new fades in, and one at the end, so the
        // last frame is the finished one whatever the app drew in between.
        await sleep(Math.max(1, g.t0 + 185 - Date.now()));
        if (this.glide !== g) continue;
        this.refresh();
        cx.notify();
        await sleep(Math.max(1, g.t0 + GLIDE + 200 - Date.now()));
        if (this.glide !== g) continue;
        this.glide = null;
        this.refresh();
        cx.notify();
      }
    });
    // A press in one of the nested views that moves this one wakes it here.
    cx.spawn(async (cx) => {
      for (;;) {
        await new Promise((go) => (this.wake = go));
        this.loadFile(cx);
        cx.notify();
      }
    });
    cx.spawn(async (cx) => {
      for (;;) {
        this.command(await nextCommand(), cx);
        this.loadFile(cx);
        cx.notify();
      }
    });
  }

  // The view's size in the px everything here is written in. What the app
  // reports is in window px, which differ when the app itself is zoomed.
  get size() {
    const zoom = Number(settings()?.zoom) || 1;
    return { width: this.raw.width / zoom, height: this.raw.height / zoom };
  }

  // The side panel's width: what was dragged, within 320 px and 70% of the window.
  get panel() {
    return Math.round(clamp(this.panelW, 320, Math.max(320, this.size.width * 0.7)));
  }

  section(id) {
    this.open.has(id) ? this.open.delete(id) : this.open.add(id);
    this.keep();
    this.hud?.set_props({ rev: ++this.rev });
  }

  // ── data ──

  live() {
    return { terminals: terminals(), spaces: spaces(), agents: agents(), panes: panes(), machines: machines() };
  }

  sync(force = false) {
    // A glide whose last drawing never came (its follow-up was lost) ends here.
    if (this.glide?.t0 != null && Date.now() - this.glide.t0 > GLIDE + 400) {
      this.glide = null;
      this.refresh();
      return true;
    }
    const live = this.live();
    const sig = signature(live);
    if (!force && sig === this.sig) return false;
    this.sig = sig;
    this.rebuild(live);
    return true;
  }

  rebuild(live = this.live()) {
    this.model = buildModel(live, this.extra, this.grouping);
    if (this.sel && !this.model.nodes.has(this.sel)) this.sel = null;
    this.lay = layout(this.model, this.collapsed, (this.size.width - 48) / (this.size.height - BAR - FOOT - 32), this.affinity());
    if (this.file && !this.lay.rects.has(this.file)) this.file = null;
    if (this.loose && !this.model.nodes.has(this.loose.anchor)) this.loose = null;
    this.connect();
    // Until you move the view yourself, it keeps everything in sight.
    if (this.auto && this.sized) return this.fit();
    this.track();
    this.refresh();
  }

  // Who talks to whom, for the arrangement: message counts in the chosen
  // window, in steps (1, 3, 8, 20). A pair moves a step only when its count is
  // well past the edge (a quarter over to go up, under 60% to come down), so
  // one more message never re-places anything.
  affinity() {
    const since = this.msgHours ? Date.now() - this.msgHours * 3600000 : 0;
    const STEPS = [1, 3, 8, 20];
    const seen = new Map();
    for (const e of this.model.edges) {
      if (e.kind !== "sent") continue;
      const n = since ? Math.max(e.ins.filter((x) => x >= since).length, e.outs.filter((x) => x >= since).length) : e.count;
      const k = e.from < e.to ? `${e.from}|${e.to}` : `${e.to}|${e.from}`;
      seen.set(k, (seen.get(k) ?? 0) + n);
    }
    const near = new Map();
    for (const k of new Set([...seen.keys(), ...this.bands.keys()])) {
      const c = seen.get(k) ?? 0;
      let b = this.bands.get(k) ?? 0;
      while (b < STEPS.length && c >= Math.ceil(STEPS[b] * 1.25)) b++;
      while (b > 0 && c < STEPS[b - 1] * 0.6) b--;
      if (b) (this.bands.set(k, b), near.set(k, STEPS[b - 1]));
      else this.bands.delete(k);
    }
    return near;
  }

  // Where everything is on screen, as text to compare.
  places(lay, z) {
    const at = new Map();
    for (const [id, r] of lay.rects) at.set(id, `${Math.round(r.x * z)},${Math.round(r.y * z)},${Math.round(r.w * z)},${Math.round(r.h * z)}`);
    return at;
  }

  lineSigs(z) {
    const sigs = new Map();
    for (const e of this.routes) sigs.set(e.id, e.pts.map((p) => `${Math.round(p.x * z)},${Math.round(p.y * z)}`).join(" "));
    for (const e of this.chips) sigs.set(e.id, [e.p, e.q].map((p) => `${Math.round(p.x * z)},${Math.round(p.y * z)}`).join(" "));
    return sigs;
  }

  // Compares what is about to be drawn with what is on screen. If anything
  // has a new place, starts a glide: what moved, what is new, what left.
  track() {
    const d = this.drawn;
    // Nothing glides before the first fitted drawing, or while the window is
    // out of sight (the app draws no frames then, and it would stop half-way).
    // Nor in the first moments after opening: facts still arriving then put
    // things straight where they belong, without sliding through each other.
    if (!ANIMATE || !d || !this.sized || checking() || appWindow()?.visible === false || Date.now() - this.born < 4000) return;
    const z = this.v.z, now = this.places(this.lay, z);
    const fresh = new Set([...now.keys()].filter((id) => !d.at.has(id)));
    const gone = [...d.at.keys()].filter((id) => !now.has(id));
    let changed = fresh.size > 0 || gone.length > 0;
    if (!changed) for (const [id, s] of now) if (d.at.get(id) !== s) { changed = true; break; }
    if (!changed) return;
    const ghosts = gone.map((id) => ({ r: d.lay.rects.get(id), node: d.model.nodes.get(id), box: d.model.containers.get(id) }))
      .filter((x) => x.r && !x.r.file && (x.r.node ? x.node : x.box));
    const sigs = this.lineSigs(z), lines = new Set();
    for (const [id, s] of sigs) if (d.lines.get(id) !== s) lines.add(id);
    this.glide = { t0: null, fresh, ghosts, lines, z: d.z };
    this.glideWake?.();
  }

  // 0: nothing is moving. 1: things glide, what left fades out. 2: what is
  // new, and the lines that changed, fade in.
  glidePhase() {
    const g = this.glide;
    if (!g) return 0;
    g.t0 ??= Date.now();
    const dt = Date.now() - g.t0;
    if (dt < 180) return 1;
    if (dt < GLIDE + 160) return 2;
    this.glide = null;
    return 0;
  }

  gliding() {
    const g = this.glide;
    return Boolean(g) && (g.t0 == null || Date.now() - g.t0 < GLIDE + 160);
  }

  // A line's description stays up after a click on its mark; again puts it away.
  pin(id) {
    this.pinned = this.pinned === id ? null : id;
    this.refresh();
    this.poke();
  }

  // The lines to draw. Quiet by default: who reports to whom, and overlap
  // warnings. Messages, mentions, file and Telegram lines show for the chosen
  // agent, or everywhere when switched on. Everything between two cards is
  // one line.
  connect() {
    const { lay, model, sel } = this;
    const now = Date.now(), since = this.msgHours ? now - this.msgHours * 3600000 : 0;
    const pairs = new Map();
    this.touching = new Set();
    for (const e of model.edges) {
      const mine = sel && (e.from === sel || e.to === sel);
      let part = { kind: e.kind, from: e.from, to: e.to, why: e.why, via: e.via, bornTo: e.bornTo, ended: e.ended, up: e.up, down: e.down };
      if (e.kind === "info" && !(this.show.info || mine)) continue;
      if (e.kind === "sent") {
        if (!(this.show.msgs || mine)) continue;
        // Only the recent ones count, as seen from whichever end saw more.
        const n = since ? Math.max(e.ins.filter((x) => x >= since).length, e.outs.filter((x) => x >= since).length) : e.count;
        if (!n) continue;
        part = { ...part, count: n, all: e.count, last: e.last };
      }
      const a = lay.shown.get(e.from), b = lay.shown.get(e.to);
      if (!a || !b || a === b) continue;
      if (mine) (this.touching.add(e.from), this.touching.add(e.to));
      const key = a < b ? `${a}|${b}` : `${b}|${a}`;
      const p = pairs.get(key) ?? pairs.set(key, { id: key, a, b, parts: [] }).get(key);
      p.parts.push({ ...part, rev: a !== p.a });
    }
    const degree = new Map();
    for (const p of pairs.values()) for (const end of [p.a, p.b]) degree.set(end, (degree.get(end) ?? 0) + 1);
    for (const p of pairs.values()) {
      p.primary = ["overlap", "reports", "spawned", "sent", "info"].find((k) => p.parts.some((x) => x.kind === k));
      // Lines to one parent share their strips; that end is what they have in common.
      const flow = p.parts.find((x) => x.kind === "reports" || x.kind === "spawned");
      // The end with more lines is the one they are gathered at; its lines
      // run together as one trunk and part at the other ends.
      p.hub = flow ? lay.shown.get(flow.to) : (degree.get(p.a) ?? 0) > (degree.get(p.b) ?? 0) ? p.a : p.b;
    }
    this.routes = route([...pairs.values()], lay);
    if (this.hovered && !pairs.has(this.hovered) && !(this.hovered.startsWith("n:") && model.nodes.has(this.hovered.slice(2)))) this.hovered = null;
    if (this.pinned && !pairs.has(this.pinned)) this.pinned = null;
    this.chips = [];
    for (const n of model.nodes.values()) {
      const mine = n.id === sel;
      const push = (kind, to) => {
        const l = chipLine(n.id, to, lay);
        if (l) this.chips.push({ id: `${kind}:${n.id}:${to}`, kind, from: n.id, to, ...l });
      };
      if (n.topicChip && (this.show.tg || mine)) push("telegram", `${n.container}|f:${n.topicChip}`);
      for (const key of n.files) {
        const to = `${n.container}|f:${key}`;
        if (this.show.files || mine || to === this.file) push("depends", to);
      }
    }
  }

  // The line under the pointer (null: none). Leaving one only clears it if
  // it is still the one that was entered.
  hover(id, from) {
    if (id === null && this.hovered !== from) return;
    if (this.hovered === id) return;
    this.hovered = id;
    this.refresh();
  }

  refresh() {
    this.rev++;
    this.world?.set_props({ rev: this.rev });
    this.hud?.set_props({ rev: this.rev });
  }

  poke() {
    this.wake?.();
  }

  // What was learned, kept for the next opening. Left out if it grew very large.
  keepFacts() {
    if (checking()) return;
    try {
      const { recap: _r, procs: _p, gate: _g, accounts: _a, ...facts } = this.extra;
      let s = JSON.stringify(facts);
      if (s.length > 600000) s = JSON.stringify({ ...facts, touched: {} });
      if (s.length <= 600000) localStorage.setItem("flow.facts", s);
    } catch (_e) {}
  }

  keep() {
    localStorage.setItem("flow", JSON.stringify({ panelW: this.panelW, open: [...this.open], collapsed: [...this.collapsed], grouping: this.grouping, show: this.show, msgHours: this.msgHours, legend: this.legend, colorBy: this.colorBy, rendered: this.rendered, look: this.look }));
  }

  troubles() {
    return Object.values(this.trouble);
  }

  // Per machine, one read-only run of probe.sh over the folders its terminals
  // are in and the user-level config folders of the agents there.
  probe(cx) {
    const by = new Map();
    for (const t of terminals()) {
      const cwd = t.foreground?.cwd ?? t.cwd;
      if (!cwd) continue;
      const m = t.address.includes("/") ? t.address.split("/")[0] : null;
      if (!by.has(m)) by.set(m, new Set());
      by.get(m).add(cwd);
      const ses = sessionOf(t);
      const uc = userConfig(t, ses ? this.extra.account[`${m ?? ""}|${ses.id}`] : null);
      if (uc) by.get(m).add(`U:${uc.dir}`);
      for (const p of taskPaths(t)) by.get(m).add(`X:${cwd}|${p}`);
      if (ses) by.get(m).add(`S:${ses.kind}|${ses.id}`);
    }
    for (const args of by.values()) args.add("TG");
    for (const [machine, args] of by) {
      cx.spawn(async (cx) => {
        try {
          this.script ??= await fs.readFile(`${appHome()}/mods/flow/probe.sh`, "utf8");
          const r = await exec("sh", ["-c", this.script, "sh", ...args], { on: machine, timeout: 30000 });
          const got = parseProbe(r.stdout);
          let changed = false;
          const put = (into, list) => {
            for (const [d, g] of Object.entries(list)) {
              const k = `${machine ?? ""}|${d}`;
              if (JSON.stringify(into[k]) !== JSON.stringify(g)) (into[k] = g), (changed = true);
            }
          };
          put(this.extra.git, got.dirs);
          put(this.extra.user, got.user);
          put(this.extra.task, got.task);
          put(this.extra.touched, got.touched);
          put(this.extra.msgs, got.msgs);
          const accounts = Object.keys(this.extra.account).length;
          put(this.extra.account, got.account);
          if (JSON.stringify(this.extra.telegram[machine ?? ""] ?? []) !== JSON.stringify(got.telegram)) (this.extra.telegram[machine ?? ""] = got.telegram), (changed = true);
          // Accounts just learned: the user-level files are asked for again, from the right folders.
          if (!accounts && Object.keys(this.extra.account).length && !this.reprobed) (this.reprobed = true), cx.timer.after(500, (cx) => this.probe(cx));
          delete this.trouble[`git:${machine}`];
          if (changed) (this.keepFacts(), this.sync(true), cx.notify());
        } catch (e) {
          this.trouble[`git:${machine}`] = `No git facts from ${machineName(machine)}`;
          this.refresh();
        }
      });
    }
  }

  // ── files ──

  fileBody(file) {
    return this.files.get(`${file.machine ?? ""}|${file.real}`) ?? null;
  }

  // Opens a file's chip (null: none). Its text is read once it's asked for,
  // read-only, on the machine it's on, and only so much of it is kept.
  openFile(id) {
    this.loose = null;
    this.file = this.file === id ? null : id;
    this.rebuild();
    this.poke();
  }

  // The open file and where it's shown from: its chip, or its agent's card.
  current() {
    if (this.loose) return { file: this.loose, rect: this.lay.rects.get(this.loose.anchor) ?? null, id: this.loose.anchor };
    const r = this.file && this.lay.rects.get(this.file);
    return r ? { file: r.file, rect: r, id: this.file } : null;
  }

  // A file from an agent's work, which has no chip of its own.
  openLoose(item) {
    this.file = null;
    this.loose = item;
    this.refresh();
  }

  expand(key) {
    this.expanded.has(key) ? this.expanded.delete(key) : this.expanded.add(key);
    this.refresh();
  }

  // One step back: out of an open file, else out of the selection. False
  // when there was nothing to step out of.
  back() {
    if (this.pinned) this.pinned = null;
    else if (this.file || this.loose) {
      this.file = null;
      this.loose = null;
    } else if (this.sel) this.sel = null;
    else return false;
    this.rebuild();
    return true;
  }

  loadFile(cx) {
    const file = this.current()?.file;
    if (!file) return;
    const k = `${file.machine ?? ""}|${file.real}`;
    const had = this.files.get(k);
    if (had && (had.loading || Date.now() - had.at < 15000)) return;
    this.files.set(k, { ...(had ?? {}), loading: true, at: Date.now() });
    cx.spawn(async () => {
      let got;
      try {
        const raw = await readTextFile(file.real, { on: file.machine });
        if (raw == null) got = { error: "The file isn't there any more." };
        else {
          const all = raw.split("\n");
          let lines = all.slice(0, FILE_LINES), text = lines.join("\n");
          if (text.length > FILE_CHARS) (text = text.slice(0, FILE_CHARS)), (lines = text.split("\n"));
          const cut = lines.length < all.length || text.length < raw.length;
          got = { text: text || "(empty)", cut: cut ? `Cut: the first ${lines.length} of ${all.length} lines shown` : null };
        }
      } catch (e) {
        got = { error: `Couldn't read it (files over 1 MiB aren't loaded): ${e?.message ?? e}` };
      }
      const changed = got.text !== had?.text || got.error !== had?.error;
      this.files.set(k, { ...got, at: Date.now() });
      if (changed) this.refresh();
    });
  }

  // A file's text, where it's shown ("side": the inspector; "place": in the
  // diagram). Rendered: Markdown laid out, code in the app's code view with
  // the theme's colours. Raw, or anything else: the plain text.
  fileView(t, file, got, where, size) {
    const box = (el) => el.flex_1().min_h(0).rounded(6).bg(t.background);
    const plain = (text) => box(div().id(`fv-${where}`)).overflow_y_scrollbar().p(10).font_family(MONO).text_size(size).line_height(1.5).text_color(t.foreground).child(text);
    if (!got || got.error || got.text == null) return plain(got ? got.error ?? "Reading the file…" : "Reading the file…");
    const kind = this.rendered ? kindOf(file) : "plain";
    if (kind === "markdown") {
      return box(div().id(`fv-${where}`)).overflow_y_scrollbar().p(12).text_size(size + 1.5).line_height(1.5).text_color(t.foreground)
        .child(TextView.markdown(`md-${where}-${file.real}`, got.text));
    }
    const state = kind === "code" && this.code?.key === `${file.machine ?? ""}|${file.real}` ? this.code[where] : null;
    if (state) return box(v_flex().overflow_hidden()).child(Editor.new(state).font_family(MONO).text_size(size + 0.5).flex_1().min_h(0));
    return plain(got.text);
  }

  // The code view keeps state of its own (one per place it's shown), made
  // outside drawing and let go when another file is opened.
  ensureCode() {
    const file = this.current()?.file;
    const got = file && this.fileBody(file);
    const key = file && got?.text != null && this.rendered && kindOf(file) === "code" ? `${file.machine ?? ""}|${file.real}` : null;
    if (this.code && (this.code.key !== key || this.code.text !== got?.text)) {
      this.code.side.release();
      this.code.place.release();
      this.code = null;
    }
    if (!key || this.code) return;
    const t = theme();
    const make = () => EditorState.new({ language: CODE[extOf(file.real)], value: got.text, readonly: true, soft_wrap: true, font_family: MONO,
      syntax: { keyword: t.ansi5, string: t.ansi2, comment: t.dim, function: t.ansi4, type: t.ansi3, number: t.ansi1, constant: t.ansi6, boolean: t.ansi6 } });
    this.code = { key, text: got.text, side: make(), place: make() };
    this.refresh();
  }

  toggleRender() {
    this.rendered = !this.rendered;
    this.keep();
    this.refresh();
  }

  // From the chosen terminal: its files in turn, then none.
  nextFile() {
    const n = this.sel && this.model.nodes.get(this.sel);
    const cur = this.file && this.lay.rects.get(this.file);
    const box = cur && this.model.containers.get(cur.container);
    const ids = (n ? [...n.files.map((key) => `${n.container}|f:${key}`), ...n.sharedFiles.map((x) => `${this.model.containers.get(n.container).byReal.has(x.key) ? n.container : n.machineBox}|f:${x.key}`)]
      : box ? [...box.shared, ...box.files].map((x) => `${box.id}|f:${x.key}`) : []).filter((id) => this.lay.rects.has(id));
    if (!ids.length) return;
    this.loose = null;
    const i = ids.indexOf(this.file);
    this.file = i + 1 < ids.length ? ids[i + 1] : n ? null : ids[0];
    this.rebuild();
    if (this.file) this.v.z >= Z_TEXT ? this.toFile() : this.reveal(this.file);
  }

  // The open file's chip to the top left, close enough that its text shows in place.
  toFile() {
    const r = this.current()?.rect;
    if (!r) return;
    const z = Math.max(this.v.z, Z_TEXT);
    this.auto = false;
    this.v = { z, x: 40 - r.x * z, y: BAR + 40 - r.y * z };
    this.refresh();
  }

  // Which account each machine's config folders belong to: the limits
  // dashboard's own configs on this computer, one per machine.
  // What each terminal's own processes are doing, per machine (read-only: one
  // ps): is it waiting on another terminal with hc wait, has it left commands
  // running. When each began is worked out once and kept, so a longer run
  // alone changes nothing.
  readProcs(cx) {
    if (appWindow()?.visible === false) return;
    const ms = new Set([null]);
    for (const t of terminals()) if (t.address.includes("/")) ms.add(t.address.split("/")[0]);
    for (const machine of ms) {
      cx.spawn(async (cx) => {
        try {
          this.procScript ??= await fs.readFile(`${appHome()}/mods/flow/procs.sh`, "utf8");
          const r = await exec("sh", ["-c", this.procScript], { on: machine, timeout: 15000 });
          const mk = machine ?? "", now = Date.now();
          const secs = (e) => { const [d, rest] = e.includes("-") ? e.split("-") : ["0", e]; return rest.split(":").reduce((a, x) => a * 60 + Number(x), 0) + Number(d) * 86400; };
          const got = {};
          for (const line of r.stdout.split("\n")) {
            const [k, tid, pid, ppid, et, cmd] = line.split("\t");
            if (k !== "P" || !cmd) continue;
            (got[`${mk}|${tid}`] ??= []).push({ pid, ppid, cmd, at: now - secs(et) * 1000 });
          }
          const all = (this.extra.procs ??= {});
          let changed = false;
          for (const key of new Set([...Object.keys(all).filter((x) => x.startsWith(`${mk}|`)), ...Object.keys(got)])) {
            const was = all[key] ?? [], is = got[key] ?? [];
            const old = new Map(was.map((p) => [`${p.pid}|${p.cmd}`, p.since]));
            const next = is.map((p) => ({ pid: p.pid, ppid: p.ppid, cmd: p.cmd, since: old.get(`${p.pid}|${p.cmd}`) ?? p.at }));
            if (JSON.stringify(next) !== JSON.stringify(was)) changed = true;
            if (next.length) all[key] = next; else delete all[key];
          }
          if (changed) (this.sync(true), cx.notify());
        } catch (_e) {}
      });
    }
  }

  // Each host's resource gate (read-only: `gate status --json` reads lock files
  // and /proc). A host that stops answering keeps its last reading for two
  // more tries, then drops out quietly. While anything holds or waits, the
  // minute it has been at is redrawn.
  readGate(cx, reveal = false) {
    if (reveal) this.gateReveal = true;
    if (this.gateReading || (!reveal && appWindow()?.visible === false)) return;
    this.gateReading = true;
    const ms = new Set([null, ...machines().map((m) => m.name || null)]);
    const all = (this.extra.gate ??= {}), fails = (this.gateFails ??= {});
    cx.spawn(async (cx) => {
      try {
        const readings = await Promise.all([...ms].map(async (machine) => {
          try {
            const r = await exec("sh", ["-c", "exec ~/.local/bin/gate status --json"], { on: machine, timeout: 10000 });
            const got = JSON.parse(r.stdout);
            return [machine ?? "", got && Array.isArray(got.leases) ? got : null];
          } catch (_e) {
            return [machine ?? "", null];
          }
        }));
        let changed = false;
        for (const [mk, got] of readings) {
          if (!got) {
            fails[mk] = (fails[mk] ?? 0) + 1;
            if (fails[mk] >= 3 && all[mk]) {
              delete all[mk];
              changed = true;
            }
            continue;
          }
          fails[mk] = 0;
          const sig = JSON.stringify([got.leases.map((l) => [l.pool, l.slot, l.terminal, l.command, l.started]), got.off, got.overloaded, got.spawn_overloaded, got.limits?.heavy_slots, got.limits?.job_slots,
            Math.round((got.cpu_pressure_pct ?? 0) / 5), Math.round((got.mem_available_pct ?? 0) / 5), got.leases.length ? Math.floor(Date.now() / 60000) : 0]);
          changed ||= all[mk]?.sig !== sig;
          all[mk] = { ...got, sig };
        }
        if (this.gateReveal) {
          const [first] = this.gateHosts(true);
          this.pop = { kind: "gate", machine: first?.[0] ?? null, x: this.size.width * 0.35 };
          changed = true;
        }
        if (changed) {
          this.sync(true);
          cx.notify();
        }
      } finally {
        this.gateReading = false;
        this.gateReveal = false;
      }
    });
  }

  // The bar lists busy hosts. An explicit gate inspection can include idle hosts.
  gateHosts(includeIdle = false) {
    return Object.keys(this.extra?.gate ?? {}).map((mk) => [mk || null, hostGate(this, mk || null)]).filter(([, h]) => h && (includeIdle || h.busy));
  }

  readAccounts(cx) {
    cx.spawn(async (cx) => {
      const directory = `${appHome()}/flow-accounts`;
      const url = (await fs.readFile(`${directory}/dashboard.txt`, "utf8").catch(() => "")).trim();
      this.limitsURL = /^https:\/\/[^\s]+$/i.test(url) ? url : null;
      const names = ["mac", ...machines().map((m) => m.name).filter(Boolean)];
      const accounts = Object.create(null);
      for (const name of names) {
        if (!/^[a-zA-Z0-9_.-]+$/.test(name)) continue;
        const raw = await fs.readFile(`${directory}/${name}.json`, "utf8").catch(() => null);
        if (!raw) continue;
        try {
          const { sources } = JSON.parse(raw);
          if (!Array.isArray(sources)) continue;
          accounts[name] = { sources: sources.filter((x) =>
            (x?.provider === "claude" || x?.provider === "codex") &&
            typeof x.account === "string" && x.account.trim() &&
            typeof x.home === "string" && x.home.trim()
          ).map(({ provider, account, home }) => ({ provider, account, home })) };
        } catch (_e) {}
      }
      this.extra.accounts = accounts;
      this.sync(true);
      cx.notify();
    });
  }

  // Parents that have ended: what the core still knows of them (a successor
  // label, their own parent), so their children's lines can follow. Read once
  // each, and again every few minutes in case a label was added since.
  readGone(cx) {
    this.goneAt ??= new Map();
    const want = new Set();
    for (const t of terminals()) if (t.parent) want.add(t.parent);
    for (const g of Object.values(this.extra.gone ?? {})) for (const a of [g.next, g.parent]) if (a) want.add(a);
    const live = new Set(terminals().filter((t) => t.state === "live" || t.state == null).map((t) => t.address));
    const now = Date.now();
    for (const addr of want) {
      if (live.has(addr) || now - (this.goneAt.get(addr) ?? 0) < 180000) continue;
      this.goneAt.set(addr, now);
      cx.spawn(async () => {
        const r = await hc(["get", "--json", addr]).catch(() => null);
        let d = null;
        try { d = JSON.parse(r.stdout); } catch {}
        if (!d || d.address == null) return;
        const far = (x) => (!x ? null : x.startsWith("mac/") ? x.slice(4) : x);
        const was = JSON.stringify(this.extra.gone?.[addr] ?? null);
        const got = { successor: d.labels?.successor ?? null, next: far(d.labels?.successor), parent: far(d.parent) };
        if (JSON.stringify(got) === was) return;
        this.extra.gone = { ...(this.extra.gone ?? {}), [addr]: got };
        this.keepFacts();
        this.sync(true);
        this.readGone(cx); // its successor or parent may have ended too
      });
    }
  }
  readRecap(cx) {
    cx.spawn(async (cx) => {
      const raw = await fs.readFile(`${appHome()}/recap-cache.json`, "utf8").catch(() => null);
      if (!raw || raw === this.recapRaw) return;
      this.recapRaw = raw;
      try {
        this.extra.recap = JSON.parse(raw).info ?? {};
      } catch (_e) {
        return;
      }
      this.sync(true);
      cx.notify();
    });
  }

  // The terminals whose text is on screen: the chosen one, and at the closest
  // zoom the ones in view.
  wanted() {
    const want = new Set();
    if (this.sel) want.add(this.sel);
    if (this.v.z >= Z_TEXT) {
      const r = this.viewRect(0);
      for (const [id, b] of this.lay.rects) {
        if (b.node && b.x < r.x1 && b.x + b.w > r.x0 && b.y < r.y1 && b.y + b.h > r.y0 && want.size < 9) want.add(id);
      }
    }
    return want;
  }

  readTexts(cx) {
    if (appWindow()?.visible === false) return;
    this.ensureCode();
    const now = Date.now();
    for (const id of this.wanted()) {
      const n = this.model.nodes.get(id);
      const had = this.text.get(id);
      // The chosen one is read often and far back: its console is open.
      const mine = id === this.sel && !this.docked;
      if (!n || this.reading.has(id) || (had && had.deep === mine && now - had.at < (mine ? (n.status === "working" ? 1400 : 4000) : n.status === "working" ? 3000 : 20000))) continue;
      this.reading.add(id);
      cx.spawn(async () => {
        const [r, facts] = await Promise.all([hc(["read", id, "--lines", mine ? "300" : "40"]).catch(() => null), mine ? hc(["get", "--json", id]).catch(() => null) : null]);
        let cols = had?.cols ?? 0;
        try { cols = JSON.parse(facts.stdout).cols || cols; } catch {}
        this.reading.delete(id);
        if (!r || r.code !== 0) return this.text.set(id, { at: Date.now(), deep: mine, raw: "", lines: ["(couldn't read this terminal)"] });
        const lines = strip(r.stdout).replace(/\r/g, "").split("\n").map((l) => l.replace(/\s+$/, ""));
        while (lines.length && !lines[lines.length - 1]) lines.pop();
        const raw = lines.join("\n");
        const changed = raw !== had?.raw;
        const kept = lines.slice(mine ? -360 : -90);
        this.text.set(id, { at: Date.now(), deep: mine, raw, cols, lines: kept, paras: mine ? paragraphs(kept, cols) : null });
        if (changed) this.refresh();
      });
    }
  }

  // ── the view ──

  viewRect(margin) {
    const { x, y, z } = this.v, W = this.size.width, H = this.size.height;
    return { x0: (-x - W * margin) / z, y0: (-y - H * margin) / z, x1: (-x + W * (1 + margin)) / z, y1: (-y + H * (1 + margin)) / z };
  }

  // Up close, only what's near the screen is drawn; panning past that redraws.
  cullRect() {
    return this.v.z >= 1.2 ? this.viewRect(0.75) : null;
  }

  moved() {
    this.auto = false;
    if (this.v.z < 1.2) return;
    const c = this.culled, r = this.viewRect(0);
    if (!c || r.x0 < c.x0 || r.y0 < c.y0 || r.x1 > c.x1 || r.y1 > c.y1) this.refresh();
  }

  fit() {
    const W = this.size.width, H = this.size.height - BAR - (this.legend ? FOOT : 0);
    const z = clamp(Math.min((W - 24) / this.lay.w, (H - 12) / this.lay.h), Z_MIN, 1.3);
    this.v = { z, x: (W - this.lay.w * z) / 2, y: BAR + (H - this.lay.h * z) / 2 };
    this.auto = true;
    this.track();
    this.refresh();
  }

  zoomTo(z, sx = this.size.width / 2, sy = this.size.height / 2) {
    this.auto = false;
    z = clamp(z, Z_MIN, Z_MAX);
    const wx = (sx - this.v.x) / this.v.z, wy = (sy - this.v.y) / this.v.z;
    this.v = { z, x: sx - wx * z, y: sy - wy * z };
  }

  // Many small steps (a pinch, a wheel) are drawn as one, a moment later.
  zoomSoon(factor, sx, sy, cx) {
    if (!this.zooming) this.shownV = this.v;
    this.zoomTo(this.v.z * factor, sx, sy);
    if (this.zooming) return;
    this.zooming = true;
    cx.timer.after(24, (cx) => {
      this.zooming = false;
      this.shownV = null;
      this.refresh();
      cx.notify();
    });
  }

  center(id, z = this.v.z) {
    const r = this.lay.rects.get(this.lay.shown.get(id) ?? id);
    if (!r) return;
    this.auto = false;
    const room = this.size.width - (this.sel ? this.panel + 24 : 0);
    this.v = { z, x: room / 2 - (r.x + r.w / 2) * z, y: BAR + (this.size.height - BAR) / 2 - (r.y + r.h / 2) * z };
    this.refresh();
  }

  reveal(id) {
    const r = this.lay.rects.get(id), v = this.viewRect(0);
    if (r && (r.x < v.x0 || r.y < v.y0 + BAR / this.v.z || r.x + r.w > v.x1 - ((this.panel + 24) / this.v.z) || r.y + r.h > v.y1)) this.center(id);
  }

  select(id) {
    if (id !== this.sel) this.follow = true;
    this.sel = id;
    this.file = null;
    this.loose = null;
    this.rebuild();
    this.poke();
  }

  // The nearest terminal in a direction from the chosen one.
  step(dx, dy) {
    const shown = [...this.lay.rects].filter(([, r]) => r.node);
    if (!shown.length) return;
    const cur = this.sel && this.lay.rects.get(this.sel);
    if (!cur?.node) {
      const v = this.viewRect(0), cx0 = (v.x0 + v.x1) / 2, cy0 = (v.y0 + v.y1) / 2;
      shown.sort((a, b) => Math.hypot(a[1].x - cx0, a[1].y - cy0) - Math.hypot(b[1].x - cx0, b[1].y - cy0));
      this.sel = shown[0][0];
    } else {
      let best = null, bestScore = Infinity;
      for (const [id, r] of shown) {
        const ax = r.x + r.w / 2 - (cur.x + cur.w / 2), ay = r.y + r.h / 2 - (cur.y + cur.h / 2);
        const along = ax * dx + ay * dy, across = Math.abs(ax * dy) + Math.abs(ay * dx);
        if (id === this.sel || along <= 1) continue;
        const score = along + across * 2.5;
        if (score < bestScore) (best = id), (bestScore = score);
      }
      if (!best) return;
      this.sel = best;
    }
    this.rebuild();
    this.v.z >= Z_MORE ? this.center(this.sel) : this.reveal(this.sel);
  }

  // Next or previous terminal, in the order they're laid out.
  cycle(d) {
    const ids = [...this.lay.rects].filter(([, r]) => r.node).map(([id]) => id);
    if (!ids.length) return;
    this.sel = ids[(ids.indexOf(this.sel) + d + ids.length) % ids.length];
    this.rebuild();
    this.v.z >= Z_MORE ? this.center(this.sel) : this.reveal(this.sel);
  }

  toggle(id) {
    this.collapsed.has(id) ? this.collapsed.delete(id) : this.collapsed.add(id);
    this.keep();
    this.rebuild();
    this.poke();
  }

  foldAll(fold) {
    this.collapsed.clear();
    if (fold) for (const c of this.model.containers.values()) if (c.parent && !this.model.containers.get(c.parent).parent) this.collapsed.add(c.id);
    this.keep();
    this.rebuild();
    this.fit();
  }

  group(g) {
    if (g === this.grouping) return;
    this.grouping = g;
    this.collapsed.clear();
    this.keep();
    this.rebuild();
    this.fit();
  }

  // Switches one kind of line on for every agent, or back to the chosen one's only.
  toggleShow(kind) {
    this.show[kind] = !this.show[kind];
    this.keep();
    this.rebuild();
  }

  // How far back messages count: an hour, a day, a week, all.
  cycleHours() {
    const steps = [1, 24, 168, 0];
    this.msgHours = steps[(steps.indexOf(this.msgHours) + 1) % steps.length];
    this.keep();
    this.rebuild();
  }

  cycleLook() {
    this.look = LOOKS[(LOOKS.indexOf(this.look) + 1) % LOOKS.length];
    this.keep();
    this.refresh();
  }

  toggleColor() {
    this.colorBy = this.colorBy === "account" ? "state" : "account";
    this.keep();
    this.refresh();
  }

  toggleLegend() {
    this.legend = !this.legend;
    this.keep();
    this.rebuild();
  }

  // In to where the chosen terminal's text reads; again, back out.
  deep() {
    if (this.file || this.loose) return this.v.z >= Z_TEXT ? this.fit() : this.toFile();
    if (!this.sel) this.step(1, 0);
    if (!this.sel) return;
    if (this.v.z >= Z_TEXT) return this.fit();
    const at = this.lay.shown.get(this.sel);
    if (at && at !== this.sel) for (let c = this.model.containers.get(this.model.nodes.get(this.sel).container); c; c = this.model.containers.get(c.parent)) this.collapsed.delete(c.id);
    this.rebuild();
    const z = clamp(Math.min(Math.max(300, this.size.width - this.panel - 24 - 60) / NODE.w, (this.size.height - BAR - 60) / NODE.h), Z_TEXT, Z_MAX);
    this.center(this.sel, z);
  }

  // The facts block of the Flow layout: drawn by the map's own code, looked
  // at a few times a second and drawn again only when the map changed.
  initStrip(cx) {
    this.strip = true;
    this.seenRev = "";
    this.tall = 0;
    if (checking()) return;
    cx.timer.every(160, (cx) => {
      const f = S.flow;
      const n = f?.sel ? f.model.nodes.get(f.sel) : null;
      const now = `${f?.rev}|${f?.sel}|${f ? [...f.open] : ""}|${f?.expanded?.size}|${n?.status}`;
      // Its height: one line and the row of sections, more when one is open.
      const asked = n?.status === "blocked" && n.info?.pending ? 34 : 0;
      const tall = !n ? 40 : f.open.size ? Math.min(300, Math.round((appWindow()?.height ?? 900) * 0.34)) : 70 + asked;
      if (tall !== this.tall) (this.tall = tall), run("layout.resize", { id: "flow-facts", px: tall });
      if (now !== this.seenRev) (this.seenRev = now), cx.notify();
    });
  }
  // In the Flow layout: the terminal beside the map follows what is chosen,
  // a moment after, so stepping through cards doesn't show each in turn.
  dock(cx) {
    this.home = shared("flow.home") ?? null;
    // What you were looking at when Flow opened: its terminal is the one shown.
    // Started again while already open (the mod was saved): what Herdr shows
    // there now is what counts.
    if (shared("flow.debug") != null) setShared("flow.debug", null);
    const fresh = shared("flow.fresh") === true;
    if (fresh) setShared("flow.fresh", false);
    const from = fresh ? this.home?.terminal ?? this.home?.agent : null;
    const at = from && this.model.nodes.has(from) ? from : focused()?.agent ?? null;
    if (at && this.model.nodes.has(at)) (this.sel = at), (this.showing = at), this.rebuild();
    if (at && at === from) run("agent.focus", { terminal: at });
    let chosen = this.sel, since = 0;
    let appAgent = focused()?.agent ?? null, keys = true;
    cx.timer.every(120, (cx) => {
      // Herdr showed another terminal there by itself (a notice was clicked,
      // an agent command ran): the map follows, so the two never disagree.
      const now = focused()?.agent ?? null;
      // Also when nothing is chosen yet: a remote host's terminals may not
      // have been on the map, so what Herdr shows is taken once they are.
      if (now !== appAgent || (!this.showing && !this.sel)) {
        appAgent = now;
        if (now && now !== this.showing && this.model.nodes.has(now)) {
          this.showing = now;
          chosen = now;
          this.point(now, cx);
          return;
        }
      }
      // The keys left the map for the terminal (a click in it, Enter): the
      // map says which card that terminal is.
      const mine = this.h.is_focused();
      if (keys && !mine && this.showing && this.model.nodes.has(this.showing) && appWindow()?.visible !== false) {
        chosen = this.showing;
        this.point(this.showing, cx);
      }
      keys = mine;
      if (this.sel !== chosen) (chosen = this.sel), (since = Date.now());
      if (!chosen || chosen === this.showing || Date.now() - since < 280 || !this.model.nodes.has(chosen)) return;
      this.showing = chosen;
      // Herdr shows it; the keys stay with the map until Enter or a click there.
      run("agent.focus", { terminal: chosen });
      cx.timer.after(80, () => this.h.focus());
    });
  }
  // Chooses a card because Herdr is showing its terminal: it is brought into
  // sight if it was out of it, and glows for a moment.
  point(id, cx) {
    for (let c = this.model.containers.get(this.model.nodes.get(id).container); c; c = this.model.containers.get(c.parent)) this.collapsed.delete(c.id);
    if (this.sel !== id) (this.sel = id), (this.file = null), (this.loose = null), (this.follow = true);
    this.rebuild();
    this.reveal(id);
    const mark = (this.flash = { id, at: Date.now() });
    this.poke();
    cx.notify();
    cx.timer.after(1500, (cx) => {
      if (this.flash !== mark) return;
      this.flash = null;
      this.refresh();
      cx.notify();
    });
  }
  // Back to the layout Flow was opened from, on the terminal last looked at
  // here: where you came from if that is still it, else that terminal's own place.
  leave() {
    const back = shared("layout.previous");
    const home = this.home;
    const was = home?.terminal ?? home?.agent ?? null;
    const shown = this.showing && this.showing !== was ? this.model.nodes.get(this.showing) : null;
    const n = shown && (shown.isAgent || shown.hasPane) ? shown : null;
    run("layout.switch", { name: back && back !== "flow" ? back : "main" });
    if (n) return void run(n.isAgent ? "agent.focus" : "pane.focus", { terminal: n.id });
    if (home?.space) run("space.select", { id: home.space });
    if (home?.tab) run("tab.select", { id: home.tab });
    if (home?.pane) run("pane.focus", { pane: home.pane });
  }
  close() {
    if (this.docked) return this.leave();
    closeOverlay(props().overlay);
  }

  // Goes to the chosen terminal, wherever it runs. The only thing Flow does
  // outside itself.
  // ── Acting on sessions: start one where you right-clicked, rename or close
  // one, and type a session's address into the terminal beside the map.

  // What is under a point of the map (in the map's own pixels).
  hitAt(p) {
    const z = this.v.z, wx = (p.x - this.v.x) / z, wy = (p.y - this.v.y) / z;
    const inside = (r) => wx >= r.x && wx <= r.x + r.w && wy >= r.y && wy <= r.y + r.h;
    for (const [id, r] of this.lay.rects) if (r.node && inside(r)) return { node: this.model.nodes.get(id) };
    let best = null;
    for (const c of this.model.containers.values()) {
      const r = this.lay.rects.get(c.id);
      if (r && inside(r) && (!best || r.depth > best.r.depth)) best = { c, r };
    }
    return best ? { box: best.c } : {};
  }

  // Where a new session goes: that machine, that Herdr space, that folder.
  placeOf(n, folder) {
    const all = spaces();
    const space = n.space && all.some((s) => s.id === n.space) ? n.space : all.find((s) => (s.machine ?? null) === (n.machine ?? null))?.id ?? null;
    // Not in a repo or folder box: where that space starts its terminals
    // (Herdr's own choice for it; empty is the machine's home).
    const sp = all.find((s) => s.id === space);
    return { machine: n.machine ?? null, space, spaceName: sp?.name ?? n.project, folder: folder ?? (sp?.folder || null) };
  }

  // A box can hold sessions on more than one machine (a project across
  // machines): one place each.
  placesIn(c) {
    const nodes = [];
    const walk = (x) => { nodes.push(...x.nodes.map((id) => this.model.nodes.get(id)).filter(Boolean)); for (const k of x.kids) walk(this.model.containers.get(k)); };
    walk(c);
    const folder = ["repo", "worktree", "folder"].includes(c.kind) ? c.path : null;
    const by = new Map();
    for (const n of nodes) if (!by.has(n.machine ?? "")) by.set(n.machine ?? "", n);
    return [...by.values()].map((n) => this.placeOf(n, folder));
  }

  placeText(pl) {
    return [pl.spaceName, machineName(pl.machine), pl.folder ? home(pl.folder) : null].filter(Boolean).join(" · ");
  }

  openMenu(p, cx) {
    if (p.y < BAR) return;
    const hit = this.hitAt(p);
    const items = [];
    const fresh = (pl, provider) => () => (this.dir.set_value(pl.folder ?? ""), this.openForm({ kind: "new", place: pl, provider }, ""));
    if (hit.node) {
      const n = hit.node, pl = this.placeOf(n, n.cwd);
      items.push({ note: true, label: `${n.name} · ${n.id}` });
      items.push({ label: "Rename…", act: () => this.openForm({ kind: "rename", node: n }, n.name) });
      items.push({ label: "New Claude session beside it…", act: fresh(pl, "claude") });
      items.push({ label: "New Codex session beside it…", act: fresh(pl, "codex") });
      items.push({ label: "Close session…", danger: true, act: () => this.openForm({ kind: "close", node: n }) });
    } else if (hit.box) {
      const places = this.placesIn(hit.box);
      items.push({ note: true, label: hit.box.label });
      for (const pl of places) items.push({ label: `New session in ${this.placeText(pl)}…`, act: fresh(pl, "claude") });
      if (!places.length) items.push({ note: true, label: "No session here to start beside" });
    } else {
      items.push({ note: true, label: "Right-click inside a box, or on a session" });
    }
    this.pop = { kind: "menu", x: p.x, y: p.y, items };
    this.refresh();
    cx.notify();
  }

  // A gate chip in the bar: its popup, or shut it if it is the one open.
  openGate(machine, e, cx) {
    if (this.pop?.kind === "gate" && this.pop.machine === machine) this.closePop();
    else {
      const zoom = Number(settings()?.zoom) || 1, o = this.origin ?? { x: this.docked ? 480 : 0, y: 0 };
      this.pop = { kind: "gate", machine, x: e.position.x / zoom - o.x, y: BAR + 4 };
      this.refresh();
    }
    cx.notify();
  }

  // The card a gate lease's terminal belongs to: its own, or, for a helper
  // terminal (a command an agent started, often finished), its agent's,
  // following its parents.
  gateOwner(machine, tid) {
    const on = (a) => (a.includes("/") ? a.split("/")[0] : "") === (machine ?? "");
    const nodes = new Map([...this.model.nodes.values()].filter((n) => (n.machine ?? "") === (machine ?? "")).map((n) => [n.short, n]));
    const live = new Map(terminals().filter((x) => on(x.address)).map((x) => [x.address.split("/").pop(), x]));
    for (let id = tid, hops = 0; id && hops < 6; hops++) {
      if (nodes.has(id)) return nodes.get(id);
      id = live.get(id)?.parent?.split("/").pop();
    }
    return null;
  }

  // A gate row was clicked: as a click on that card (it is chosen, and the
  // layout's terminal switches to it), brought into sight, the popup shut.
  goTo(id) {
    this.closePop();
    const n = this.model.nodes.get(id);
    for (let c = this.model.containers.get(n?.container); c; c = this.model.containers.get(c.parent)) this.collapsed.delete(c.id);
    this.select(id);
    this.reveal(id);
  }

  openForm(pop, value) {
    const at = this.pop ?? { x: this.size.width / 2 - 180, y: 120 };
    this.pop = { ...pop, x: at.x, y: at.y };
    if (value != null) {
      this.inp.set_value(value);
      if (value) this.inp.set_selected_range({ start: 0, end: value.length });
      this.inp.focus();
    } else this.h.focus();
    this.refresh();
  }

  closePop() {
    this.pop = null;
    this.inp?.blur();
    this.h.focus();
    this.refresh();
  }

  popSubmit(cx) {
    const p = this.pop;
    if (!p) return;
    const text = this.inp.value().trim();
    if (p.kind === "new") this.startSession(p, text, cx);
    else if (p.kind === "rename") {
      if (text && text !== p.node.name) this.renameSession(p.node, text, cx);
      this.closePop();
    }
    cx.notify();
  }

  // A new tab in that space, the agent started in that folder, as Herdr's own
  // New menu starts one (programs.json's run). It doesn't take you there.
  startSession(p, name, cx) {
    if (p.busy) return;
    p.busy = true;
    p.note = "Starting…";
    this.refresh();
    cx.spawn(async (cx) => {
      let list = [];
      try { list = await knownAgents({ on: p.place.machine }); } catch (e) { list = null; p.note = `Couldn't ask ${machineName(p.place.machine)} which agents it has: ${e}`; }
      const a = list?.find((x) => x.installed && new RegExp(p.provider, "i").test(`${x.name} ${(x.run ?? []).join(" ")}`));
      if (list && !a) p.note = `${p.provider === "codex" ? "Codex" : "Claude"} isn't installed on ${machineName(p.place.machine)}.`;
      // The folder as the form says (empty: that machine's home, asked of it,
      // so Herdr doesn't fall back to the focused terminal's folder).
      let folder = this.dir.value().trim();
      if (!folder) folder = (await exec("sh", ["-c", "printf %s \"$HOME\""], { on: p.place.machine, timeout: 8000 }).catch(() => null))?.stdout?.trim() ?? "";
      if (folder.startsWith("~") && !p.place.machine) folder = userHome() + folder.slice(1);
      if (a && !folder) (p.note = "Couldn't tell which folder to start in."), (list = null);
      if (!a || !p.place.space || !list) {
        if (a && list && !p.place.space) p.note = `No Herdr space on ${machineName(p.place.machine)} to start it in.`;
        p.busy = false;
        this.refresh();
        return cx.notify();
      }
      // Started as that machine's hc template for it (what herdr-spawn and
      // hc run use): there it carries the workspace's account, the folder-trust
      // launcher and auto mode. Without one, the New menu's command; Codex
      // without --no-daemon, which its wrapper adds itself (given twice, Codex
      // refuses to start).
      const tpl = await exec("sh", ["-c", "PATH=$HOME/.local/bin:$PATH; hc templates --json"], { on: p.place.machine, timeout: 10000 })
        .then((r) => JSON.parse(r.stdout).templates.find((x) => x.name === p.provider)).catch(() => null);
      const argv = tpl?.command ? ["/bin/sh", "-c", `exec ${tpl.command}`] : p.provider === "codex" ? a.run.filter((x) => x !== "--no-daemon") : a.run;
      // In the Flow layout it is shown at once in the terminal beside the map
      // (the map follows); in the overlay it starts in the background.
      run("tab.new", { ...(name ? { name } : {}), space: p.place.space, folder, argv, focus: Boolean(this.docked) });
      if (this.pop === p) this.closePop();
      cx.notify();
    });
  }

  // Its tab (or its pane, when it shares the tab) takes the name, and so does
  // its card: a label, since a terminal's own name can't be changed.
  renameSession(n, name, cx) {
    const p = panes().find((x) => x.terminal === n.id);
    if (p) {
      const alone = panes().filter((x) => x.tab === p.tab).length === 1;
      if (alone) run("tab.rename", { id: p.tab, name });
      else run("pane.rename", { pane: p.pane, name });
    }
    cx.spawn(async (cx) => {
      await hc(["label", n.id, `flow.name=${name}`]).catch(() => null);
      this.sync(true);
      cx.notify();
    });
  }

  // Ends its program, then closes the pane it was in.
  closeSession(n, cx) {
    const p = panes().find((x) => x.terminal === n.id);
    run("terminal.kill", { terminal: n.id });
    if (p) cx.timer.after(800, () => { if (panes().some((x) => x.pane === p.pane)) run("pane.close", { pane: p.pane }); });
    this.closePop();
    cx.notify();
  }

  // Where a carried card would go if let go here: another space on its own
  // machine (a tab can't change machines). Null over its own space.
  dropAt(id, p) {
    const n = this.model.nodes.get(id), hit = this.hitAt(p);
    const box = hit.node ? this.model.containers.get(hit.node.container) : hit.box;
    if (!n || !box) return null;
    const pl = this.placesIn(box).find((x) => (x.machine ?? null) === (n.machine ?? null));
    if (!pl) return { err: `Can't move to another machine` };
    if (!pl.space || pl.space === n.space) return null;
    return { space: pl.space, spaceName: pl.spaceName };
  }

  // Its whole tab goes to that space (every pane in it), as herdr-show does:
  // a change to that machine's layout, with its version checked.
  moveTo(id, to, cx) {
    cx.spawn(async (cx) => {
      const r = await exec(`${userHome()}/.local/bin/herdr-show`, [id, "--space", to.spaceName], { timeout: 20000 }).catch((e) => ({ stderr: String(e), code: 1 }));
      if (r.code) notify({ title: "Flow couldn't move the tab", body: (r.stderr || r.stdout || "").trim().slice(0, 200), level: "error" });
      this.sync(true);
      cx.notify();
    });
  }

  // A card let go in the terminal: its address is pasted there, as the
  // terminal's machine would write it, and Enter is left to you. The
  // clipboard is put back as it was.
  typeInto(id, cx) {
    const n = this.model.nodes.get(id), to = this.showing && this.model.nodes.get(this.showing);
    if (!n || !this.showing) return;
    const bare = n.id.split("/").pop();
    const addr = (n.machine ?? null) === (to?.machine ?? null) ? bare : n.machine ? n.id : `mac/${bare}`;
    const old = cx.read_from_clipboard();
    cx.write_to_clipboard(addr);
    run("pane.focus", { terminal: this.showing });
    run("terminal.paste", {});
    cx.timer.after(500, (cx) => { if (old !== undefined) cx.write_to_clipboard(old); });
  }

  jump() {
    const n = this.sel && this.model.nodes.get(this.sel);
    if (!n) return;
    // In the layout its terminal is right there: the keys go to it.
    if (this.docked) return void run("pane.focus", { terminal: n.id });
    this.close();
    if (n.isAgent) run("agent.focus", { terminal: n.id });
    else if (n.hasPane) run("pane.focus", { terminal: n.id });
    else run("terminal.peek", { terminal: n.id });
  }

  command(c, cx) {
    const pan = 140;
    if (c === "focus") return this.h.focus();
    if (c === "zoom_in") (this.zoomTo(this.v.z * 1.3), this.refresh());
    else if (c === "zoom_out") (this.zoomTo(this.v.z / 1.3), this.refresh());
    else if (c === "fit") this.fit();
    else if (c === "next") this.cycle(1);
    else if (c === "prev") this.cycle(-1);
    else if (c === "left") this.step(-1, 0);
    else if (c === "right") this.step(1, 0);
    else if (c === "up") this.step(0, -1);
    else if (c === "down") this.step(0, 1);
    else if (c === "pan_left") ((this.v.x += pan), this.moved());
    else if (c === "pan_right") ((this.v.x -= pan), this.moved());
    else if (c === "pan_up") ((this.v.y += pan), this.moved());
    else if (c === "pan_down") ((this.v.y -= pan), this.moved());
    else if (c === "read") this.deep();
    else if (c === "group") this.group(this.grouping === "machine" ? "project" : "machine");
    else if (c === "files") this.toggleShow("files");
    else if (c === "mentions") this.toggleShow("info");
    else if (c === "telegram") this.toggleShow("tg");
    else if (c === "hours") this.cycleHours();
    else if (c === "file") this.nextFile();
    else if (c === "file_close") this.openFile(null);
    else if (c === "legend") this.toggleLegend();
    else if (c === "narrower" || c === "wider") ((this.panelW = clamp(this.panel + (c === "wider" ? 120 : -120), 320, Math.max(320, this.size.width * 0.7))), this.keep(), this.refresh());
    else if (c === "color") this.toggleColor();
    else if (c === "look") this.cycleLook();
    else if (c === "messages") this.toggleShow("msgs");
    else if (c === "fold") this.foldAll(true);
    else if (c === "unfold") this.foldAll(false);
    else if (c === "toggle") this.foldSelected();
    else if (c === "go") this.jump();
    else if (c === "close") this.close();
    // Esc: out of a file, then out of the selection, and only then out of Flow.
    else if (c === "escape") this.back() || this.docked || this.close();
    else if (c === "leave") this.close();
    else if (c === "facts") this.sel && this.section("facts");
    else if (c === "deselect") while (this.back());
    // The gate popups without a mouse: each busy host's in turn, then shut;
    // gate_go goes to the first session listed in the open one.
    else if (c === "gate") {
      const hosts = this.gateHosts(true).map(([m]) => m);
      if (!hosts.length && this.pop?.kind !== "gate") return this.readGate(cx, true);
      const i = this.pop?.kind === "gate" ? hosts.indexOf(this.pop.machine) + 1 : 0;
      if (i >= hosts.length) this.closePop();
      else (this.pop = { kind: "gate", machine: hosts[i], x: this.size.width * 0.35 }), this.refresh();
    } else if (c === "gate_go" && this.pop?.kind === "gate") {
      const g = this.extra?.gate?.[this.pop.machine ?? ""];
      const n = (g?.leases ?? []).map((l) => this.gateOwner(this.pop.machine, l.terminal)).find(Boolean);
      if (n) this.goTo(n.id);
    }
    else if (c === "render") this.toggleRender();
    // Writes the whole model to a file, to work on the layout away from the app.
    else if (c === "snapshot") {
      const m = this.model;
      const file = (x) => ({ key: x.key, label: x.label, tag: x.tag, scope: x.scope, shared: x.shared, users: x.users });
      fs.writeFile(`${appHome()}/flow-model.json`, JSON.stringify({
        size: this.size, roots: m.roots, edges: m.edges,
        nodes: [...m.nodes.values()].map((n) => ({ id: n.id, name: n.name, status: n.status, container: n.container, created: n.created, machine: n.machine, files: n.files, topicChip: n.topicChip ?? null, short: n.short })),
        containers: [...m.containers.values()].map((c) => ({ id: c.id, kind: c.kind, label: c.label, parent: c.parent, kids: c.kids, nodes: c.nodes, project: c.project, files: c.files.map(file), shared: c.shared.map(file) })),
      })).catch(() => {});
    }
    // Writes the lines now known to a file, to compare one build with another.
    else if (c === "dump") {
      const name = (id) => `${id} ${this.model.nodes.get(id)?.name ?? ""}`.trim();
      fs.writeFile(`${appHome()}/flow-edges.json`, JSON.stringify(this.model.edges.map((e) => `${e.kind}: ${name(e.from)} -> ${name(e.to)}${e.count ? ` x${e.count}` : ""}`).sort(), null, 1)).catch(() => {});
    }
    // The chosen agent's first changed (else read) file, as a click in the inspector opens it.
    else if (c === "work") {
      const n = this.sel && this.model.nodes.get(this.sel);
      const x = n && (n.work.changed[0] ?? n.work.read[0]);
      if (x) this.openLoose(x);
    }
  }

  // Folds the repo the chosen terminal is in; again opens it.
  foldSelected() {
    const n = this.sel && this.model.nodes.get(this.sel);
    if (!n) return;
    const at = this.lay.shown.get(n.id);
    this.toggle(at !== n.id ? at : n.container);
  }

  render() {
    if (this.strip) {
      const f = S.flow, t = theme();
      const n = f?.sel ? f.model.nodes.get(f.sel) : null;
      const win = appWindow();
      const past = this.lights && win?.platform === "macos" && win.titlebar === "none" && !win.fullscreen ? ((appLayout()?.traffic_lights?.[0] ?? 12) + 64) / (Number(settings()?.zoom) || 1) : 12;
      if (!n) return div().size_full().flex().items_center().pl(past).pr(12).text_size(12).text_color(t.dim).child("Choose a session on the map: its terminal shows here.");
      return Hud.prototype.inspector.call({ lights: this.lights }, t, f, n, (el) => el, 0, 0, true);
    }
    const t = theme();
    const zoom = Number(settings()?.zoom) || 1;
    const v = this.shownV ?? this.v;
    // The world moves with its cards while they glide; never otherwise.
    const glide = this.gliding() ? { duration: GLIDE, easing: "ease-in-out" } : STILL;
    const at = (e) => ({ x: (e.local_position ?? e.position).x / zoom, y: (e.local_position ?? e.position).y / zoom });
    const KEYS = {
      "=": "zoom_in", "+": "zoom_in", "shift-=": "zoom_in", "-": "zoom_out", "0": "fit", f: "fit",
      left: "left", right: "right", up: "up", down: "down",
      "shift-left": "pan_left", "shift-right": "pan_right", "shift-up": "pan_up", "shift-down": "pan_down",
      "]": "next", "[": "prev", ",": "narrower", ".": "wider", x: "facts", n: "next", p: "prev",
      z: "read", g: "group", d: "files", v: "file", r: "render", a: "color", s: "look", m: "messages", i: "mentions", t: "telegram", w: "hours", l: "legend", c: "fold", e: "unfold", space: "toggle", enter: "go",
    };
    return div().id("flow-root").size_full().relative().overflow_hidden().bg(t.canvas)
      .track_focus(this.h)
      .on_size_change((size, cx) => {
        const first = !this.sized;
        this.raw = size;
        this.sized = true;
        if (first) this.drawn = null;
        // A new size of window: everything is brought into sight again.
        this.rebuild();
        this.fit();
        cx.notify();
      })
      .on_key_down((e, cx) => {
        // A menu or form open: Esc puts it away, and its keys are its own.
        if (this.pop) {
          if (e.key === "escape") (cx.stop_propagation(), this.closePop(), cx.notify());
          else if (e.key === "enter" && this.pop.kind === "close") (cx.stop_propagation(), this.closeSession(this.pop.node, cx));
          return;
        }
        const c = KEYS[e.keystroke];
        if (!c) return;
        cx.stop_propagation();
        this.command(c, cx);
        this.poke();
        cx.notify();
      })
      .on_scroll_wheel((e, cx) => {
        const d = e.delta_lines && !e.delta.x && !e.delta.y ? { x: e.delta_lines.x * 40, y: e.delta_lines.y * 40 } : e.delta;
        if (e.modifiers.platform || e.modifiers.control) {
          const p = at(e);
          this.zoomSoon(Math.exp(clamp(d.y, -60, 60) * 0.006), p.x, p.y, cx);
        } else {
          this.v = { ...this.v, x: this.v.x + d.x / zoom, y: this.v.y + d.y / zoom };
          this.moved();
        }
        cx.notify();
      })
      .on_pinch((e, cx) => {
        const p = at(e);
        this.zoomSoon(1 + e.delta, p.x, p.y, cx);
        cx.notify();
      })
      // Drag anywhere to pan; a press that didn't move is a click.
      // Right-click (or Control-click): what can be done there.
      .on_mouse_down("right", (e, cx) => {
        const p = at(e);
        this.origin = { x: e.position.x / zoom - p.x, y: e.position.y / zoom - p.y };
        this.openMenu(p, cx);
      })
      .on_mouse_down("left", (e, cx) => {
        const p = at(e);
        this.origin = { x: e.position.x / zoom - p.x, y: e.position.y / zoom - p.y };
        if (e.modifiers.control) {
          this.cardDown = null;
          this.swallow = true;
          return void this.openMenu(p, cx);
        }
        if (this.pop) (this.closePop(), cx.notify());
        this.h.focus();
        this.drag = { x: e.position.x / zoom - this.v.x, y: e.position.y / zoom - this.v.y, sx: e.position.x, sy: e.position.y };
        this.dragged = false;
      })
      .on_window_mouse_move((e, cx) => {
        if (this.resizing) {
          if (e.pressed_button !== "left") return void ((this.resizing = false), this.keep());
          this.panelW = clamp(this.size.width - 12 - e.position.x / zoom, 320, Math.max(320, this.size.width * 0.7));
          this.hud.set_props({ rev: ++this.rev });
          return;
        }
        if (!this.drag) return;
        if (e.pressed_button !== "left") return void (this.drag = null);
        if (!this.dragged && Math.hypot(e.position.x - this.drag.sx, e.position.y - this.drag.sy) < 5) return;
        this.dragged = true;
        // From a card, beside its terminal: carried, to be let go in the terminal.
        if (this.cardDown && this.origin) {
          const x = e.position.x / zoom - this.origin.x, y = e.position.y / zoom - this.origin.y;
          this.carry = { id: this.cardDown, x, y, to: x < 0 ? null : this.dropAt(this.cardDown, { x, y }) };
          this.refresh();
          return void cx.notify();
        }
        this.v = { ...this.v, x: e.position.x / zoom - this.drag.x, y: e.position.y / zoom - this.drag.y };
        this.moved();
        cx.notify();
      })
      .on_window_mouse_up("left", (_e, cx) => {
        if (this.resizing) {
          this.resizing = false;
          this.keep();
          this.hud.set_props({ rev: ++this.rev });
        }
        if (this.carry) {
          const c = this.carry;
          this.carry = null;
          // Let go left of the map: in the terminal column.
          if (c.x < 0 && this.docked) this.typeInto(c.id, cx);
          else if (c.to?.space) this.moveTo(c.id, c.to, cx);
          this.refresh();
          cx.notify();
        }
        this.cardDown = null;
        if (this.swallow) cx.timer.after(60, () => (this.swallow = false));
        // A press that began on the bare canvas and didn't move puts the
        // inspector away.
        const bare = this.drag && !this.dragged && !this.itemDown;
        this.itemDown = false;
        if (bare && (this.sel || this.file || this.loose)) {
          while (this.back());
          cx.notify();
        }
        this.drag = null;
        // The click that ends a drag comes right after: it's told by this.
        if (this.dragged) cx.timer.after(60, () => (this.dragged = false));
      })
      .child(div().id("flow-world").absolute().left(v.x).top(v.y).when(ANIMATE, (el) => el.transition("left", glide).transition("top", glide)).child(this.world))
      .child(this.hud);
  }
}
