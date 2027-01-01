/*
 * From flat views to solid parts. Pure: takes the shapes on the sheet, returns solids for the 3D view.
 *
 * 1. Every shape belongs to the smallest slice its center is in, and every slice to a piece. Pieces are
 *    worked out separately, then stood in a row.
 * 2. Parts are rects, circles, and closed outlines drawn with lines (named by the label inside them).
 * 3. A piece's views are lined up axis by axis by the parts they share: same name, same length. So a plan
 *    of just the frame, or a detail drawn elsewhere, lands where it belongs. A view that shares nothing is
 *    centered on the rest (standing on the same floor in Z).
 * 4. A part drawn in two views that look along different axes (same name, same extent on the axis they
 *    share) is fully known: each view supplies the size the other can't see. Two legs in the front view
 *    and two in the side view make four. An outline also matches on one of its straight edges, because a
 *    notched shelf behind the legs shows only the part of its edge between them.
 * 5. A part seen from one direction only uses its own depth and setback if it has them. Otherwise it gets
 *    a guessed thickness, flush with the parts it touches, and is marked `guessed`.
 *
 * A circle inside a part is a hole through it, unless the circle has a depth, which makes it a round part.
 */
import { bbox, rectCorners, type Box } from "./geometry.ts";
import type { CircleShape, Depth, LineShape, Pt, Shape, SliceShape, SliceView, TextShape, Units } from "./types.ts";
import { fmtLen } from "./units.ts";
import { VIEWS, type Dir } from "./views.ts";

const TOL = 0.02; // inches; views typed in fractions and millimetres still pair up
export const GUESS_DEPTH = 1.5;

type Iv = [number, number];
export type Round = { x: number; y: number; r: number };
export type Solid = {
  key: string;
  piece: string;
  name: string;
  /** The shapes on the sheet this part was made from. */
  ids: string[];
  /** The outline is in this view's u, v; it is extruded along the view's n from n0 to n1. */
  view: SliceView;
  outline: Pt[];
  round: Round | null;
  holes: Round[];
  /** The outline is not a plain rectangle or circle. */
  poly: boolean;
  n0: number;
  n1: number;
  /** Lowest corner and size in world X, Y, Z. */
  at: [number, number, number];
  size: [number, number, number];
  guessed: boolean;
};
export type ModelIssue = { level: "warn" | "note"; text: string; ids: string[]; piece: string };
/** `dx` is how far east the piece stands from its own origin when all pieces are shown in a row. */
export type Piece = { name: string; views: SliceView[]; slices: number; parts: number; dx: number };
export type Model = { pieces: Piece[]; solids: Solid[]; issues: ModelIssue[] };

type Part = {
  ids: string[];
  /** As written, and as compared. */
  label: string;
  name: string;
  own: Depth;
  view: SliceView;
  slice: string;
  /** World extent on each axis; the view's own depth axis is unknown. */
  iv: (Iv | null)[];
  /** For an outline drawn with lines: the extent of each straight edge, per axis. */
  edges: Iv[][];
  poly: boolean;
  tilted: boolean;
  outline: Pt[];
  round: Round | null;
  holes: Round[];
  box: Box;
  done: boolean;
};

const signed = (d: Dir, a: number, b: number): Iv => (d.sign > 0 ? [a, b] : [-b, -a]);
const same = (a: Iv, b: Iv) => Math.abs(a[0] - b[0]) <= TOL && Math.abs(a[1] - b[1]) <= TOL;
const norm = (s: string | undefined) => (s || "").trim().toLowerCase();
const plural = (n: number, one: string, many = one + "s") => `${n} ${n === 1 ? one : many}`;

const area = (s: SliceShape) => s.w * s.h;
const inFrame = (f: SliceShape, x: number, y: number) => Math.abs(x - f.cx) <= f.w / 2 && Math.abs(y - f.cy) <= f.h / 2;

/** The slice a shape belongs to: the smallest one around its center. A line has to be wholly inside. */
export function sliceOf(s: Shape, shapes: Shape[]): SliceShape | null {
  if (s.t === "slice") return null;
  const b = bbox(s, shapes);
  let best: SliceShape | null = null;
  for (const f of shapes) {
    if (f.t !== "slice" || (best && area(f) >= area(best))) continue;
    const inside = s.t === "line" ? inFrame(f, s.x1, s.y1) && inFrame(f, s.x2, s.y2) : inFrame(f, (b.x0 + b.x1) / 2, (b.y0 + b.y1) / 2);
    if (inside) best = f;
  }
  return best;
}

/** The piece a slice belongs to; "" when it doesn't say. */
export const pieceOf = (s: SliceShape) => (s.piece || "").trim();

/** Closed outlines made of lines, as corner points. Loose ends and lines that only touch a side are left out. */
function outlines(lines: LineShape[]): { pts: Pt[]; ids: string[] }[] {
  const key = (x: number, y: number) => Math.round(x / TOL) + ":" + Math.round(y / TOL);
  const at = new Map<string, { p: Pt; lines: Set<LineShape> }>();
  const ends = (l: LineShape) => [key(l.x1, l.y1), key(l.x2, l.y2)];
  for (const l of lines) {
    const [a, b] = ends(l);
    if (a === b) continue;
    for (const [k, p] of [[a, { x: l.x1, y: l.y1 }], [b, { x: l.x2, y: l.y2 }]] as const) {
      if (!at.has(k)) at.set(k, { p, lines: new Set() });
      at.get(k)!.lines.add(l);
    }
  }
  const open = [...at.keys()];
  while (open.length) {
    const n = at.get(open.pop()!)!;
    if (n.lines.size !== 1) continue;
    const [l] = n.lines;
    for (const k of ends(l)) {
      at.get(k)!.lines.delete(l);
      open.push(k);
    }
  }
  const out: { pts: Pt[]; ids: string[] }[] = [],
    seen = new Set<string>();
  for (const [start, node] of at) {
    if (seen.has(start) || !node.lines.size) continue;
    const pts: Pt[] = [],
      ids: string[] = [];
    let k = start,
      simple = true,
      via: LineShape | null = null;
    while (!seen.has(k)) {
      seen.add(k);
      const n = at.get(k)!;
      if (n.lines.size !== 2) {
        simple = false; // a crossing: no telling which way the outline goes
        break;
      }
      pts.push(n.p);
      const next: LineShape = [...n.lines].find((l) => l !== via)!;
      ids.push(next.id);
      const [a, b] = ends(next);
      k = a === k ? b : a;
      via = next;
    }
    if (simple && k === start && pts.length > 2) out.push({ pts, ids });
  }
  return out;
}
const polyArea = (p: Pt[]) => Math.abs(p.reduce((a, q, i) => a + q.x * p[(i + 1) % p.length].y - p[(i + 1) % p.length].x * q.y, 0)) / 2;
function inPoly(p: Pt[], x: number, y: number) {
  let inside = false;
  for (let i = 0, j = p.length - 1; i < p.length; j = i++)
    if (p[i].y > y !== p[j].y > y && x < ((p[j].x - p[i].x) * (y - p[i].y)) / (p[j].y - p[i].y) + p[i].x) inside = !inside;
  return inside;
}
/** Distance from a point to the outline itself. */
function toEdge(p: Pt[], x: number, y: number) {
  let best = Infinity;
  p.forEach((a, i) => {
    const b = p[(i + 1) % p.length],
      dx = b.x - a.x,
      dy = b.y - a.y,
      t = Math.max(0, Math.min(1, ((x - a.x) * dx + (y - a.y) * dy) / (dx * dx + dy * dy || 1)));
    best = Math.min(best, Math.hypot(x - a.x - t * dx, y - a.y - t * dy));
  });
  return best;
}

export function buildModel(shapes: Shape[], units: Units): Model {
  const frames = shapes.filter((s) => s.t === "slice");
  const names = [...new Set(frames.map(pieceOf))];
  const inside = new Map<string, Shape[]>(frames.map((f) => [f.id, []]));
  const loose: string[] = [];
  if (frames.length)
    for (const s of shapes) {
      if (s.t === "slice" || s.t === "dim") continue;
      const f = sliceOf(s, shapes);
      if (f) inside.get(f.id)!.push(s);
      else if (s.t === "rect" || s.t === "circle") loose.push(s.id);
    }

  const model: Model = { pieces: [], solids: [], issues: [] };
  const spans: Iv[] = [];
  names.forEach((name, i) => {
    const mine = frames.filter((f) => pieceOf(f) === name),
      { solids, issues } = solvePiece(mine, inside, shapes, units);
    for (const s of solids) model.solids.push({ ...s, key: i + "/" + s.key, piece: name });
    for (const q of issues) model.issues.push({ ...q, piece: name });
    model.pieces.push({ name, views: [...new Set(mine.map((f) => f.view))], slices: mine.length, parts: solids.length, dx: 0 });
    spans.push([Math.min(0, ...solids.map((s) => s.at[0])), Math.max(0, ...solids.map((s) => s.at[0] + s.size[0]))]);
  });
  // stand the pieces in a row, with room to walk between them
  const gap = Math.max(...spans.map((r) => r[1] - r[0]), 0) * 0.3;
  let x = 0;
  model.pieces.forEach((p, i) => {
    if (i) p.dx = x + gap - spans[i][0];
    x = p.dx + spans[i][1];
  });
  if (loose.length) model.issues.push({ level: "note", text: `${plural(loose.length, "part sits", "parts sit")} outside every slice.`, ids: loose, piece: "" });
  return model;
}

type Raw = Omit<ModelIssue, "piece">;
function solvePiece(frames: SliceShape[], inside: Map<string, Shape[]>, shapes: Shape[], units: Units): { solids: Omit<Solid, "piece">[]; issues: Raw[] } {
  const issues: Raw[] = [];
  const warn = (text: string, ids: string[] = []) => issues.push({ level: "warn", text, ids });
  const note = (text: string, ids: string[] = []) => issues.push({ level: "note", text, ids });
  const called = (f: SliceShape) => VIEWS[f.view].label + (f.name ? ` (${f.name})` : "");

  /* read the parts in each view, in paper coordinates */
  const parts: Part[] = [];
  for (const f of frames) {
    const list = inside.get(f.id) || [],
      def = VIEWS[f.view],
      here: Part[] = [];
    const part = (p: Pick<Part, "ids" | "label" | "own" | "outline" | "round" | "box"> & { poly?: boolean; tilted?: boolean }) => {
      const iv: (Iv | null)[] = [null, null, null],
        edges: Iv[][] = [[], [], []];
      iv[def.u.axis] = signed(def.u, p.box.x0, p.box.x1);
      iv[def.v.axis] = signed(def.v, p.box.y0, p.box.y1);
      if (p.poly)
        p.outline.forEach((a, i) => {
          const b = p.outline[(i + 1) % p.outline.length];
          if (Math.abs(a.y - b.y) < 1e-6) edges[def.u.axis].push(signed(def.u, Math.min(a.x, b.x), Math.max(a.x, b.x)));
          else if (Math.abs(a.x - b.x) < 1e-6) edges[def.v.axis].push(signed(def.v, Math.min(a.y, b.y), Math.max(a.y, b.y)));
        });
      here.push({ poly: false, tilted: false, ...p, name: norm(p.label), view: f.view, slice: f.id, iv, edges, holes: [], done: false });
    };
    const labels = list.filter((s): s is TextShape => s.t === "text");
    for (const o of outlines(list.filter((s) => s.t === "line"))) {
      const xs = o.pts.map((p) => p.x),
        ys = o.pts.map((p) => p.y);
      part({ ids: o.ids, label: "", own: {}, outline: o.pts, round: null, poly: true, box: { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) } });
    }
    // an outline is called what the label inside it says, without a trailing count like "x2"
    for (const t of labels) {
      const b = bbox(t, shapes),
        x = (b.x0 + b.x1) / 2,
        y = (b.y0 + b.y1) / 2;
      const host = here.filter((p) => inPoly(p.outline, x, y)).sort((a, c) => polyArea(a.outline) - polyArea(c.outline))[0];
      if (host && !host.label) {
        host.label = t.text.replace(/\s*[x×]\s*\d+$/i, "").trim();
        host.name = norm(host.label);
      }
    }
    for (const s of list)
      if (s.t === "rect") part({ ids: [s.id], label: s.name || "", own: s, outline: rectCorners(s), round: null, box: bbox(s, shapes), tilted: Math.abs((s.rot || 0) % 90) > 1e-6 });
    for (const c of list) {
      if (c.t !== "circle") continue;
      if (c.depth == null) {
        // a hole goes through the smallest part around it
        const host = here
          .filter((p) => !p.round && inPoly(p.outline, c.cx, c.cy) && toEdge(p.outline, c.cx, c.cy) > c.r)
          .sort((a, b) => polyArea(a.outline) - polyArea(b.outline))[0];
        if (host) {
          const hole = { x: c.cx, y: c.cy, r: c.r },
            // a circle within a circle is a counterbore; only the smaller one goes all the way through
            over = host.holes.findIndex((h) => Math.hypot(h.x - hole.x, h.y - hole.y) < h.r + hole.r);
          if (over < 0) host.holes.push(hole);
          else if (hole.r < host.holes[over].r) host.holes[over] = hole;
          continue;
        }
      }
      part({ ids: [c.id], label: c.name || "", own: c, outline: [], round: { x: c.cx, y: c.cy, r: c.r }, box: bbox(c, shapes) });
    }
    if (!here.length) note(`The ${called(f)} slice is empty.`, [f.id]);
    parts.push(...here);
  }

  /* line the views up, one axis at a time; `span` is the whole piece's extent */
  const adrift = new Map<string, string>();
  const span = ([0, 1, 2] as const).map((axis): Iv | null => {
    const waiting = new Map<string, Part[]>();
    for (const p of parts) if (p.iv[axis]) waiting.set(p.slice, [...(waiting.get(p.slice) || []), p]);
    if (!waiting.size) return null;
    const placed: Part[] = [];
    const move = (r: Iv, by: number): Iv => [r[0] + by, r[1] + by];
    const shift = (p: Part, by: number) => {
      p.iv[axis] = move(p.iv[axis]!, by);
      p.edges[axis] = p.edges[axis].map((e) => move(e, by));
      const def = VIEWS[p.view],
        across = def.u.axis === axis,
        d = by * (across ? def.u.sign : def.v.sign),
        k = across ? "x" : "y";
      p.box = across ? { ...p.box, x0: p.box.x0 + d, x1: p.box.x1 + d } : { ...p.box, y0: p.box.y0 + d, y1: p.box.y1 + d };
      p.outline = p.outline.map((q) => ({ ...q, [k]: q[k] + d }));
      if (p.round) p.round = { ...p.round, [k]: p.round[k] + d };
      p.holes = p.holes.map((h) => ({ ...h, [k]: h[k] + d }));
    };
    const extent = (list: Part[]): Iv => [Math.min(...list.map((p) => p.iv[axis]![0])), Math.max(...list.map((p) => p.iv[axis]![1]))];
    const sizes = (p: Part) => [p.iv[axis]!, ...p.edges[axis]];
    const centered = (list: Part[]) => {
      const a = extent(placed),
        b = extent(list);
      return axis === 2 ? a[0] - b[0] : (a[0] + a[1] - b[0] - b[1]) / 2;
    };
    /** The shift that makes the most same-named parts coincide with ones already placed. */
    const vote = (list: Part[]) => {
      const by: number[] = [];
      for (const p of list)
        if (p.name)
          for (const q of placed)
            if (q.name === p.name) for (const a of sizes(p)) for (const b of sizes(q)) if (Math.abs(a[1] - a[0] - b[1] + b[0]) <= TOL) by.push(b[0] - a[0]);
      by.sort((a, b) => a - b);
      const mid = centered(list);
      let best = { count: 0, by: mid };
      for (let i = 0, j = 0; i < by.length; i++) {
        while (j < by.length && by[j] - by[i] <= TOL) j++;
        const count = j - i;
        if (count > best.count || (count === best.count && Math.abs(by[i] - mid) < Math.abs(best.by - mid))) best = { count, by: by[i] };
      }
      return best;
    };
    const settle = (id: string, by: number) => {
      for (const p of waiting.get(id)!) {
        shift(p, by);
        placed.push(p);
      }
      waiting.delete(id);
    };
    settle([...waiting].reduce((a, b) => (b[1].length > a[1].length ? b : a))[0], 0);
    while (waiting.size) {
      const [id, best] = [...waiting].map(([id, list]) => [id, vote(list)] as const).reduce((a, b) => (b[1].count > a[1].count ? b : a));
      if (!best.count) {
        const a = extent(placed),
          b = extent(waiting.get(id)!),
          off = b[1] - b[0] - (a[1] - a[0]);
        if (Math.abs(off) > TOL)
          adrift.set(id, `is ${fmtLen(b[1] - b[0], units)} ${["east to west", "north to south", "tall"][axis]} where the other views are ${fmtLen(a[1] - a[0], units)}, with no matching part to line it up by`);
      }
      settle(id, best.by);
    }
    // the middle of the piece is X = 0, Y = 0, and its lowest part stands on Z = 0
    const all = extent(parts.filter((p) => p.iv[axis])),
      home = axis === 2 ? -all[0] : -(all[0] + all[1]) / 2;
    for (const p of placed) shift(p, home);
    return move(all, home);
  });
  for (const f of frames) if (adrift.has(f.id)) warn(`${called(f)} ${adrift.get(f.id)}, so its parts may be out of place.`, [f.id]);

  /* build solids */
  const solids = new Map<string, Omit<Solid, "piece">>();
  const shaped = (p: Part) => !!p.round || p.holes.length > 0 || p.poly || p.tilted;
  const emit = (p: Part, depth: Iv, from: Part[], guessed: boolean) => {
    const def = VIEWS[p.view],
      iv = p.iv.slice() as Iv[];
    iv[def.n.axis] = depth;
    const key = iv.map((r) => r.map((v) => Math.round(v * 200)).join(":")).join("|");
    const ids = from.flatMap((q) => q.ids),
      had = solids.get(key),
      label = from.find((q) => q.name)?.label || "";
    for (const q of from) q.done = true;
    if (had) {
      // the same part seen from another side; keep whichever outline says more
      for (const id of ids) if (!had.ids.includes(id)) had.ids.push(id);
      had.guessed &&= guessed;
      had.name ||= label;
      if (!shaped(p) || had.round || had.holes.length || (had.poly && !p.holes.length)) return;
    }
    const [n0, n1] = signed(def.n, depth[0], depth[1]);
    solids.set(key, {
      key,
      name: had?.name || label,
      ids: had?.ids || ids,
      view: p.view,
      outline: p.outline,
      round: p.round,
      holes: p.holes,
      poly: p.poly,
      n0,
      n1,
      at: [iv[0][0], iv[1][0], iv[2][0]],
      size: [iv[0][1] - iv[0][0], iv[1][1] - iv[1][0], iv[2][1] - iv[2][0]],
      guessed: had ? had.guessed : guessed,
    });
  };

  /** Do two parts agree on an axis? An outline may show only one of its edges in the other view. */
  const fits = (p: Part, q: Part, axis: number) =>
    same(p.iv[axis]!, q.iv[axis]!) || p.edges[axis].some((e) => same(e, q.iv[axis]!)) || q.edges[axis].some((e) => same(e, p.iv[axis]!));
  const own = (p: Part) => p.own.depth != null;
  const partnered = new Set<Part>();
  for (let i = 0; i < parts.length; i++)
    for (let j = i + 1; j < parts.length; j++) {
      const p = parts[i],
        q = parts[j],
        pn = VIEWS[p.view].n.axis,
        qn = VIEWS[q.view].n.axis;
      if (pn === qn || (p.name && q.name && p.name !== q.name)) continue;
      const shared = (3 - pn - qn) as 0 | 1 | 2;
      if (!fits(p, q, shared)) continue;
      if (own(p) || own(q)) {
        // one of them already says how deep it is; the other is that same part from another side
        if (own(p)) partnered.add(q);
        if (own(q)) partnered.add(p);
        continue;
      }
      // a view along the third axis that shows parts of this name has the last word on where they are;
      // if it has the outline, the part is built from that instead
      const name = p.name || q.name;
      const third = name ? parts.filter((r) => r.name === name && VIEWS[r.view].n.axis === shared) : [];
      if (third.length && !third.some((r) => (!r.poly || p.poly || q.poly) && fits(r, p, qn) && fits(r, q, pn))) continue;
      const [a, b] = (shaped(q) && !shaped(p)) || (q.poly && !p.poly) ? [q, p] : [p, q];
      emit(a, b.iv[VIEWS[a.view].n.axis]!, [a, b], false);
    }

  /** The model's extent along a view's n; the far end is unknown when no other view shows it. */
  const along = (p: Part): Iv | null => {
    const n = VIEWS[p.view].n,
      r = span[n.axis];
    return r && signed(n, r[0], r[1]);
  };
  const place = (p: Part, setback: number, depth: number, guessed: boolean) => {
    const n = VIEWS[p.view].n,
      r = along(p),
      near = r ? r[1] : 0;
    const put = (a: number, b: number) => emit(p, signed(n, a, b), [p], guessed);
    put(near - setback - depth, near - setback);
    if (p.own.mirror && r) put(r[0] + setback, r[0] + setback + depth);
  };
  for (const p of parts) if (own(p)) place(p, p.own.setback ?? 0, p.own.depth!, false);

  const known = [...solids.values()];
  const guesses: string[][] = [];
  const clash = new Map<string, { label: string; ids: string[] }>();
  for (const p of parts) {
    if (p.done || partnered.has(p)) continue;
    if (p.name) {
      // what shows of a part that is already known, such as its edge either side of a cutout
      const hosts = known.filter((k) => norm(k.name) === p.name && p.iv.every((r, a) => !r || (r[0] >= k.at[a] - TOL && r[1] <= k.at[a] + k.size[a] + TOL)));
      if (hosts.length) {
        for (const k of hosts) for (const id of p.ids) if (!k.ids.includes(id)) k.ids.push(id);
        continue;
      }
      if (parts.some((q) => q.name === p.name && VIEWS[q.view].n.axis !== VIEWS[p.view].n.axis)) {
        const c = clash.get(p.name) || { label: p.label, ids: [] };
        c.ids.push(...p.ids);
        clash.set(p.name, c);
      } else guesses.push(p.ids);
    } else guesses.push(p.ids);
    let setback = p.own.setback;
    if (setback == null) {
      // flush with the parts it touches: an apron between two legs sits at the legs' face
      const near = along(p)?.[1] ?? 0,
        n = VIEWS[p.view].n;
      setback = 0;
      for (const q of parts) {
        if (q === p || q.view !== p.view) continue;
        const touch = q.box.x0 <= p.box.x1 + TOL && q.box.x1 >= p.box.x0 - TOL && q.box.y0 <= p.box.y1 + TOL && q.box.y1 >= p.box.y0 - TOL;
        if (!touch) continue;
        const faces = known.filter((k) => q.ids.some((id) => k.ids.includes(id))).map((k) => signed(n, k.at[n.axis], k.at[n.axis] + k.size[n.axis])[1]);
        if (faces.length) setback = Math.max(setback, near - Math.max(...faces));
      }
    }
    place(p, setback, GUESS_DEPTH, true);
  }
  if (clash.size) {
    const all = [...clash.values()],
      some = all.slice(0, 4).map((c) => c.label).join(", ") + (all.length > 4 ? ` and ${all.length - 4} more` : "");
    warn(`${some}: in more than one view, but the sizes or places don't match, so the depth is a guess.`, all.flatMap((c) => c.ids));
  }
  if (guesses.length) {
    const one = guesses.length === 1;
    note(`${plural(guesses.length, "part is", "parts are")} seen from one direction only, so ${one ? "its" : "their"} depth is a guess. Set Depth, or draw ${one ? "it" : "them"} in another view.`, guesses.flat());
  }
  const unnamed = [...new Set([...solids.values()].filter((s) => !s.name && !s.round && !s.guessed).flatMap((s) => s.ids))];
  if (unnamed.length && frames.length > 1) note("Unnamed parts are paired by size alone. Give a part the same name in each view to be sure.", unnamed);

  return { solids: [...solids.values()], issues };
}
