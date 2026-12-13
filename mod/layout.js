// Where everything goes, in world units (the screen shows them times the
// zoom), and how lines get from one card to another.
//
// Inside every container its contents stand in columns that follow the flow:
// whoever starts or is reported to comes first, what it started comes after
// it, left to right. Between columns, and along the top and bottom of every
// container, is free space that nothing is ever placed in. Lines run only in
// that free space, so they go around cards and never through them.

export const NODE = { w: 250, h: 96 };
const FOLDED = { h: 46 };
const HEAD = 34;
const PAD = 18; // inside a container's edge: also the free strip down each side
const LANE = 18; // the free strip along a container's top and bottom
const GX = 42; // between columns: the free strip lines turn in
const GY = 20; // between things stacked in a column
const FILE = { h: 22, gap: 8 };
const FLOW = new Set(["reports", "spawned"]);

// A chip is as wide as its name, and chips wrap inside their container.
const chipW = (f, max) => Math.min(max, Math.max(84, (f.label.length + (f.tag ? f.tag.length + 1 : 0)) * 6.5 + 30));
function flow(files, w) {
  const chips = [];
  let x = 0, y = 0;
  for (const f of files) {
    const cw = chipW(f, w);
    if (x > 0 && x + cw > w) (x = 0), (y += FILE.h + 6);
    chips.push({ f, x, y, w: cw });
    x += cw + FILE.gap;
  }
  return { chips, h: files.length ? y + FILE.h + 10 : 0 };
}

// The arrangement, of a few tried, that shows biggest in a window of this shape.
// `near` says who talks to whom: pairs of terminals ("a|b", a < b) with a
// weight. Things that talk more stand next to each other, where who reports
// to whom leaves the order open.
export function layout(model, collapsed, want = 1.7, near = null) {
  const relations = columnRelations(model, near);
  let best = null;
  for (const rows of [2, 3, 4, 5, 7]) {
    const l = arrange(model, collapsed, rows, relations, want);
    const score = Math.min(want / l.w, 1 / l.h);
    if (!best || score > best.score) best = { l, score };
  }
  return best.l;
}

function columnRelations({ containers, nodes, roots, edges }, near) {
  const groups = new Map([["", roots]]);
  for (const c of containers.values()) groups.set(c.id, c.kids.length ? c.kids : c.nodes);
  const owners = new Map();
  const relations = new Map();
  for (const [owner, units] of groups) {
    if (units.length < 2) continue;
    relations.set(owner, { up: new Map(units.map((u) => [u, new Set()])), talk: new Map() });
    for (const unit of units) owners.set(unit, owner);
  }

  const placements = new Map();
  const placedIn = (id) => {
    if (placements.has(id)) return placements.get(id);
    const result = new Map();
    const add = (unit) => {
      if (owners.has(unit)) result.set(owners.get(unit), unit);
    };
    add(id);
    for (let c = containers.get(nodes.get(id)?.container ?? containers.get(id)?.parent); c; c = containers.get(c.parent)) add(c.id);
    placements.set(id, result);
    return result;
  };
  const eachPair = (from, to, add) => {
    const destination = placedIn(to);
    for (const [owner, a] of placedIn(from)) {
      const b = destination.get(owner);
      if (b !== undefined && a !== b) add(relations.get(owner), a, b);
    }
  };
  for (const e of edges) {
    if (FLOW.has(e.kind)) eachPair(e.from, e.to, ({ up }, a, b) => up.get(a).add(b));
  }
  for (const [pair, weight] of near ?? []) {
    const [from, to] = pair.split("|");
    eachPair(from, to, ({ talk }, a, b) => {
      const key = a < b ? `${a}|${b}` : `${b}|${a}`;
      talk.set(key, (talk.get(key) ?? 0) + weight);
    });
  }
  return relations;
}

function arrange(model, collapsed, rows, relations, want) {
  const { containers, nodes } = model;
  const rects = new Map(); // id -> {x, y, w, h, depth, ...}
  const boxes = new Map(); // container id (or "") -> its columns and free strips
  const parentOf = new Map(); // unit id -> the container it stands in ("" at the top)

  // What stands in for a terminal: itself, or the outermost folded container around it.
  const shown = new Map();
  for (const n of nodes.values()) {
    let at = n.id;
    for (let c = containers.get(n.container); c; c = containers.get(c.parent)) if (collapsed.has(c.id)) at = c.id;
    shown.set(n.id, at);
  }
  // Columns for units that report to each other, with ties broken by age.
  const columns = (owner, units) => {
    if (units.length < 2) return units.length ? [units] : [];
    const index = new Map(units.map((u, i) => [u, i]));
    const { up, talk } = relations.get(owner);
    const w = (a, b) => talk.get(a < b ? `${a}|${b}` : `${b}|${a}`) ?? 0;
    // The first stays first; then, each time, whichever talks most with the
    // ones just placed (the nearest counting most). With nothing to go on,
    // the order they came in. So one more message never changes anything.
    const together = (group, placed) => {
      if (group.length < 2) return group;
      // How much each talks with what already stands in earlier columns:
      // the most talkative come first, nearest to them.
      const before = new Map(group.map((u) => [u, placed.reduce((s, p) => s + w(u, p), 0)]));
      const rest = [...group], out = [];
      while (rest.length) {
        let best = 0, score = 0;
        rest.forEach((u, i) => {
          let s = before.get(u) * 0.25;
          for (let k = out.length - 1, d = 1; k >= 0 && d <= 3; k--, d++) s += w(u, out[k]) / d;
          if (s > score) (best = i), (score = s);
        });
        out.push(rest.splice(best, 1)[0]);
      }
      return out;
    };
    const depth = new Map();
    const visit = (u, seen) => {
      if (depth.has(u)) return depth.get(u);
      if (seen.has(u)) return 0; // a loop: broken here
      seen.add(u);
      let d = 0;
      for (const p of up.get(u)) if (index.get(p) !== undefined) d = Math.max(d, visit(p, seen) + 1);
      seen.delete(u);
      depth.set(u, d);
      return d;
    };
    for (const u of units) visit(u, new Set());
    const layers = [];
    for (const u of units) (layers[depth.get(u)] ??= []).push(u);
    const cols = [];
    const place = new Map();
    for (const layer of layers) {
      if (!layer) continue;
      const key = (u) => {
        const ps = [...up.get(u)].filter((p) => place.has(p));
        return ps.length ? Math.min(...ps.map((p) => place.get(p))) : 1e6 + index.get(u);
      };
      const keys = new Map(layer.map((u) => [u, key(u)]));
      layer.sort((a, b) => keys.get(a) - keys.get(b) || index.get(a) - index.get(b));
      // Those hanging from the same unit (or from none) may stand in any
      // order: the ones that talk to each other more go side by side.
      if (talk.size) {
        const sorted = [];
        for (let i = 0; i < layer.length; ) {
          let j = i;
          const same = (u) => keys.get(u) === keys.get(layer[i]) || (keys.get(u) >= 1e6 && keys.get(layer[i]) >= 1e6);
          while (j < layer.length && same(layer[j])) j++;
          sorted.push(...together(layer.slice(i, j), [...place.keys()]));
          i = j;
        }
        layer.splice(0, layer.length, ...sorted);
      }
      const per = Math.ceil(layer.length / Math.ceil(layer.length / rows));
      for (let i = 0; i < layer.length; i += per) {
        const col = layer.slice(i, i + per);
        col.forEach((u, k) => place.set(u, cols.length * 100 + k));
        cols.push(col);
      }
    }
    return cols;
  };

  const sizeOf = (u) => (nodes.has(u) ? { w: NODE.w, h: NODE.h } : containers.get(u).size);

  const measure = (id) => {
    const c = containers.get(id);
    const units = c.kids.length ? c.kids : c.nodes;
    for (const k of c.kids) measure(k);
    const cols = columns(id, units);
    const widths = cols.map((col) => Math.max(...col.map((u) => sizeOf(u).w)));
    const heights = cols.map((col) => col.reduce((h, u) => h + sizeOf(u).h, 0) + (col.length - 1) * GY);
    const inner = Math.max(widths.reduce((a, b) => a + b, 0) + Math.max(0, cols.length - 1) * GX, 200);
    const body = cols.length ? Math.max(...heights) : 26;
    const shared = flow(c.shared, inner), own = flow(c.files, inner);
    return (c.size = { w: inner + PAD * 2, h: HEAD + shared.h + LANE + body + LANE + (own.h ? own.h : 0) + PAD - LANE / 2, cols, widths, body, shared, own });
  };

  const place = (id, x, y, depth) => {
    const c = containers.get(id);
    rects.set(id, { x, y, w: c.size.w, h: c.size.h, depth, folded: false });
    for (const chip of c.size.shared.chips) rects.set(`${id}|f:${chip.f.key}`, { x: x + PAD + chip.x, y: y + HEAD + chip.y, w: chip.w, h: FILE.h, file: chip.f, container: id });
    const top = y + HEAD + c.size.shared.h + LANE;
    const box = { id, cols: [], top: top - LANE / 2, bottom: top + c.size.body + LANE / 2, left: x + PAD / 2, right: x + c.size.w - PAD / 2, x0: x, x1: x + c.size.w };
    let cx = x + PAD;
    c.size.cols.forEach((col, i) => {
      box.cols.push({ x0: cx, x1: cx + c.size.widths[i] });
      let cy = top;
      for (const u of col) {
        parentOf.set(u, id);
        const s = sizeOf(u);
        if (nodes.has(u)) rects.set(u, { x: cx, y: cy, w: s.w, h: s.h, node: true, col: i });
        else (place(u, cx, cy, depth + 1), (rects.get(u).col = i));
        cy += s.h + GY;
      }
      cx += c.size.widths[i] + GX;
    });
    boxes.set(id, box);
    for (const chip of c.size.own.chips) rects.set(`${id}|f:${chip.f.key}`, { x: x + PAD + chip.x, y: top + c.size.body + LANE + chip.y, w: chip.w, h: FILE.h, file: chip.f, container: id });
  };

  for (const c of containers.values()) c.size = null;
  for (const id of model.roots) measure(id);
  // The outermost boxes stand in columns too, in a box of their own with no frame.
  // A few of them (the usual case) are packed: every way of sharing them out
  // over columns is tried, and the one that shows biggest in the window wins,
  // so a narrow box is never stacked on a wide one with empty space beside it.
  // Among ways that show about as big, the one taking the least room.
  const pack = (units) => {
    const n = units.length, size = units.map(sizeOf);
    let best = null;
    const at = new Array(n).fill(0);
    const tryIt = (used) => {
      const w = new Array(used).fill(0), h = new Array(used).fill(0);
      for (let i = 0; i < n; i++) (w[at[i]] = Math.max(w[at[i]], size[i].w)), (h[at[i]] += size[i].h + (h[at[i]] ? GY + 16 : 0));
      const W = w.reduce((a, b) => a + b, 0) + (used - 1) * (GX + 10) + 64, H = Math.max(...h) + 64;
      const score = Math.min(want / W, 1 / H);
      const near = best && score > best.score * 0.98 && score <= best.score * 1.02;
      if (!best || score > best.score * 1.02 || (near && W * H < best.area)) best = { score: near ? Math.max(score, best.score) : score, area: W * H, at: [...at], used };
    };
    const go = (i, used) => {
      if (i === n) return tryIt(used);
      for (let c = 0; c <= used && c < n; c++) (at[i] = c), go(i + 1, Math.max(used, c + 1));
    };
    go(0, 0);
    const out = Array.from({ length: best.used }, () => []);
    units.forEach((u, i) => out[best.at[i]].push(u));
    return out;
  };
  const cols = model.roots.length > 1 && model.roots.length <= 7 && want ? pack(model.roots) : columns("", model.roots);
  const widths = cols.map((col) => Math.max(...col.map((u) => sizeOf(u).w)));
  const body = Math.max(0, ...cols.map((col) => col.reduce((h, u) => h + sizeOf(u).h, 0) + (col.length - 1) * (GY + 16)));
  const M = 32;
  const W = widths.reduce((a, b) => a + b, 0) + Math.max(0, cols.length - 1) * (GX + 10) + M * 2, H = body + M * 2;
  const top = { id: "", cols: [], top: M / 2, bottom: H - M / 2, left: M / 2, right: W - M / 2, x0: 0, x1: W };
  let cx = M;
  cols.forEach((col, i) => {
    top.cols.push({ x0: cx, x1: cx + widths[i] });
    let cy = M;
    for (const u of col) {
      parentOf.set(u, "");
      place(u, cx, cy, 0);
      rects.get(u).col = i;
      cy += sizeOf(u).h + GY + 16;
    }
    cx += widths[i] + GX + 10;
  });
  boxes.set("", top);
  // A folded container keeps its place and its width, and so does everything
  // around it: only what is inside goes, and it shrinks to a bar. Nothing
  // else moves, so it is easy to see what was folded and to find it again.
  const drop = (id) => {
    const c = containers.get(id);
    for (const f of [...c.shared, ...c.files]) rects.delete(`${id}|f:${f.key}`);
    for (const n of c.nodes) rects.delete(n);
    for (const k of c.kids) (drop(k), rects.delete(k), boxes.delete(k));
  };
  for (const id of collapsed) {
    const r = rects.get(id);
    if (!r) continue; // inside another folded one
    drop(id);
    boxes.delete(id);
    r.full = r.h;
    r.h = FOLDED.h;
    r.folded = true;
  }
  return { rects, shown, boxes, parentOf, w: W, h: H };
}

// ── lines ──

// Lines between cards, one per pair, through the free strips only. Each is a
// list of corner points. Lines that leave a column the same way share the
// strip beside it, so many lines between two boxes run as one trunk and part
// near their ends; lines of different ends get tracks of their own in a strip
// so they can be told apart.
export function route(pairs, lay) {
  const { rects, boxes, parentOf } = lay;
  const up = (id) => {
    const out = [id];
    for (let p = parentOf.get(id); p !== undefined; p = parentOf.get(p)) {
      out.push(p);
      if (p === "") break;
    }
    return out;
  };
  const strips = new Map(); // strip key -> the ends using it, in order of first use
  let trial = false; // measuring a way, not taking it: claims no track
  const track = (key, hub) => {
    if (trial) return null;
    if (!strips.has(key)) strips.set(key, []);
    const list = strips.get(key);
    if (!list.includes(hub)) list.push(hub);
    return { key, hub };
  };
  // The free vertical strip beside a column, on one side of it.
  const beside = (box, col, side) => {
    const last = box.cols.length - 1;
    if (side < 0) return col === 0 ? { x: box.left, k: `${box.id}|L` } : { x: (box.cols[col - 1].x1 + box.cols[col].x0) / 2, k: `${box.id}|g${col - 1}` };
    return col === last ? { x: box.right, k: `${box.id}|R` } : { x: (box.cols[col].x1 + box.cols[col + 1].x0) / 2, k: `${box.id}|g${col}` };
  };
  const lane = (box, y) => (Math.abs(y - box.top) <= Math.abs(y - box.bottom) ? { y: box.top, k: `${box.id}|T` } : { y: box.bottom, k: `${box.id}|B` });

  // From a card out to the edge of the container `until` stands in, leaving
  // every box on the way by the given side.
  const climb = (from, until, side, hub) => {
    const r = rects.get(from);
    let y = r.y + r.h / 2;
    const pts = [{ x: side < 0 ? r.x : r.x + r.w, y }];
    let cur = from;
    while (cur !== until) {
      const box = boxes.get(parentOf.get(cur));
      const col = rects.get(cur).col;
      const outer = side < 0 ? col === 0 : col === box.cols.length - 1;
      if (!outer) {
        const g = beside(box, col, side), l = lane(box, y);
        pts.push({ x: g.x, y, tx: track(g.k, hub) }, { x: g.x, y: l.y, tx: track(g.k, hub), ty: track(l.k, hub) });
        y = l.y;
        pts.push({ x: side < 0 ? box.x0 : box.x1, y, ty: track(l.k, hub) });
      } else pts.push({ x: side < 0 ? box.x0 : box.x1, y });
      cur = box.id;
    }
    return { pts, y };
  };

  // Two boxes one right above the other in a column: the line goes through
  // the gap between them. Each end comes out to a side strip of its own box,
  // runs along it to the edge that faces the other box, and the two meet in
  // the gap. Of the four ways to pick sides, the shortest is taken.
  const through = (pair, L, ua, ub, hub) => {
    const ra = rects.get(ua), rb = rects.get(ub);
    if (!boxes.has(ua) || !boxes.has(ub) || ra.col !== rb.col) return null;
    const [hi, lo] = ra.y < rb.y ? [ra, rb] : [rb, ra];
    for (const [id, r] of rects) if (parentOf.get(id) === L && r.col === ra.col && r.y > hi.y && r.y < lo.y) return null;
    const y = (hi.y + hi.h + lo.y) / 2, gk = `${L}|gap|${ra.col}|${Math.round(y)}`;
    const end = (from, unit, side) => {
      const c = climb(from, unit, side, hub), box = boxes.get(unit);
      const k = `${unit}|${side < 0 ? "L" : "R"}`, x = side < 0 ? box.left : box.right;
      const last = c.pts.pop();
      return [...c.pts, { ...last, x, tx: track(k, hub) }, { x, y, tx: track(k, hub), ty: track(gk, hub) }];
    };
    const length = (pts) => pts.reduce((n, p, i) => (i ? n + Math.abs(p.x - pts[i - 1].x) + Math.abs(p.y - pts[i - 1].y) : 0), 0);
    let best = null;
    trial = true;
    for (const sa of [-1, 1]) for (const sb of [-1, 1]) {
      const n = length([...end(pair.a, ua, sa), ...end(pair.b, ub, sb).reverse()]);
      if (!best || n < best.n - 0.5) best = { n, sa, sb };
    }
    trial = false;
    return [...end(pair.a, ua, best.sa), ...end(pair.b, ub, best.sb).reverse()];
  };

  const out = [];
  for (const pair of pairs) {
    if (!rects.has(pair.a) || !rects.has(pair.b)) continue;
    const ca = up(pair.a), cb = up(pair.b);
    const L = ca.find((x) => cb.includes(x) && boxes.has(x));
    if (L === undefined) continue;
    const ua = ca[ca.indexOf(L) - 1], ub = cb[cb.indexOf(L) - 1];
    if (!ua || !ub) continue;
    const box = boxes.get(L);
    const colA = rects.get(ua).col, colB = rects.get(ub).col;
    // Facing sides when in different columns; the same side when stacked.
    const sa = colA < colB ? 1 : colA > colB ? -1 : colA === box.cols.length - 1 && colA > 0 ? -1 : 1;
    const sb = colA === colB ? sa : -sa;
    const hub = pair.hub ?? pair.b;
    const gap = through(pair, L, ua, ub, hub);
    if (gap) {
      out.push({ ...pair, raw: gap });
      continue;
    }
    const A = climb(pair.a, ua, sa, hub), B = climb(pair.b, ub, sb, hub);
    const ga = beside(box, colA, sa), gb = beside(box, colB, sb);
    const mid = [];
    if (ga.k === gb.k && colA === colB) {
      // One above the other in a column: the line runs just beside the two
      // (and whatever stands between them), not out at the column's far edge,
      // which a wider neighbour further down may have pushed a long way off.
      const ra = rects.get(ua), rb = rects.get(ub);
      const y0 = Math.min(ra.y, rb.y), y1 = Math.max(ra.y + ra.h, rb.y + rb.h);
      let x = sa > 0 ? -Infinity : Infinity;
      for (const [id, r] of rects) {
        if (parentOf.get(id) !== L || r.col !== colA || r.y + r.h < y0 || r.y > y1) continue;
        x = sa > 0 ? Math.max(x, r.x + r.w) : Math.min(x, r.x);
      }
      x = sa > 0 ? Math.min(ga.x, x + 16) : Math.max(ga.x, x - 16);
      const k = `${ga.k}|${Math.round(x)}`;
      mid.push({ x, y: A.y, tx: track(k, hub) }, { x, y: B.y, tx: track(k, hub) });
    } else if (ga.k === gb.k) mid.push({ x: ga.x, y: A.y, tx: track(ga.k, hub) }, { x: ga.x, y: B.y, tx: track(ga.k, hub) });
    else {
      const l = lane(box, (A.y + B.y) / 2);
      mid.push({ x: ga.x, y: A.y, tx: track(ga.k, hub) }, { x: ga.x, y: l.y, tx: track(ga.k, hub), ty: track(l.k, hub) },
        { x: gb.x, y: l.y, tx: track(gb.k, hub), ty: track(l.k, hub) }, { x: gb.x, y: B.y, tx: track(gb.k, hub) });
    }
    out.push({ ...pair, raw: [...A.pts, ...mid, ...B.pts.reverse()] });
  }
  // Tracks: each end's lines a little apart from the next end's, within the strip.
  const shift = (t, room) => {
    if (!t) return 0;
    const list = strips.get(t.key), n = list.length;
    const step = Math.min(6, room / Math.max(1, n - 1));
    return (list.indexOf(t.hub) - (n - 1) / 2) * step;
  };
  for (const e of out) {
    const pts = e.raw.map((p) => ({ x: p.x + shift(p.tx, GX - 18), y: p.y + shift(p.ty, LANE - 6) }));
    // Corners only: points in a straight run are dropped.
    e.pts = pts.filter((p, i) => {
      if (i === 0 || i === pts.length - 1) return true;
      const a = pts[i - 1], b = pts[i + 1];
      const same = Math.abs(a.x - p.x) < 0.5 && Math.abs(a.y - p.y) < 0.5;
      const straight = (Math.abs(a.x - p.x) < 0.5 && Math.abs(p.x - b.x) < 0.5) || (Math.abs(a.y - p.y) < 0.5 && Math.abs(p.y - b.y) < 0.5);
      return !same && !straight;
    });
    delete e.raw;
  }
  return out;
}

// A line from a card to one of its chips: straight down (or up) onto it when
// the chip sits under the card, a gentle curve otherwise.
export function chipLine(from, to, lay) {
  const ra = lay.rects.get(lay.shown.get(from) ?? from), rb = lay.rects.get(to);
  if (!ra || !rb || !ra.node) return null;
  const cx = rb.x + rb.w / 2, down = rb.y > ra.y;
  const ax = Math.min(ra.x + ra.w - 12, Math.max(ra.x + 12, cx));
  const bx = Math.min(rb.x + rb.w - 8, Math.max(rb.x + 8, ax));
  const p = { x: ax, y: down ? ra.y + ra.h : ra.y }, q = { x: bx, y: down ? rb.y : rb.y + rb.h };
  const d = Math.min(26, Math.abs(q.y - p.y) * 0.45) * (down ? 1 : -1);
  return { p, q, c1: { x: p.x, y: p.y + d }, c2: { x: q.x, y: q.y - d } };
}
