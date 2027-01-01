/*
 * From flat views to solid parts. Pure: takes the shapes on the sheet, returns solids for the 3D view.
 *
 * 1. Every rect and circle belongs to the smallest slice its center is in.
 * 2. Views are lined up by the outer bounds of the parts in them: centered across X and Y, standing on the
 *    lowest part in Z. So a frame can be drawn loosely, but every view has to show the full extent.
 * 3. A part drawn in two views that look along different axes (same name, same extent on the axis they
 *    share) is fully known: each view supplies the size the other can't see. Two legs in the front view
 *    and two in the side view make four.
 * 4. A part seen from one direction only uses its own depth and setback if it has them. Otherwise it gets
 *    a guessed thickness, flush with the parts it touches, and is marked `guessed`.
 *
 * A circle inside a rect is a hole through it, unless the circle has a depth, which makes it a round part.
 */
import { bbox, rectCorners, type Box } from "./geometry.ts";
import type { CircleShape, Pt, RectShape, Shape, SliceShape, SliceView, Units } from "./types.ts";
import { fmtLen } from "./units.ts";
import { VIEWS, type Dir } from "./views.ts";

const TOL = 0.02; // inches; views typed in fractions and millimetres still pair up
export const GUESS_DEPTH = 1.5;

type Iv = [number, number];
export type Round = { x: number; y: number; r: number };
export type Solid = {
  key: string;
  name: string;
  /** The shapes on the sheet this part was made from. */
  ids: string[];
  /** The outline is in this view's u, v; it is extruded along the view's n from n0 to n1. */
  view: SliceView;
  outline: Pt[];
  round: Round | null;
  holes: Round[];
  n0: number;
  n1: number;
  /** Lowest corner and size in world X, Y, Z. */
  at: [number, number, number];
  size: [number, number, number];
  guessed: boolean;
};
export type ModelIssue = { level: "warn" | "note"; text: string; ids: string[] };
export type Model = { solids: Solid[]; views: SliceView[]; issues: ModelIssue[] };

type Part = {
  s: RectShape | CircleShape;
  name: string;
  view: SliceView;
  /** World extent on each axis; the view's own depth axis is unknown. */
  iv: (Iv | null)[];
  outline: Pt[];
  round: Round | null;
  holes: Round[];
  box: Box;
  done: boolean;
};

const signed = (d: Dir, a: number, b: number): Iv => (d.sign > 0 ? [a, b] : [-b, -a]);
const same = (a: Iv, b: Iv) => Math.abs(a[0] - b[0]) <= TOL && Math.abs(a[1] - b[1]) <= TOL;
const norm = (s: string | undefined) => (s || "").trim().toLowerCase();
const nameOf = (s: RectShape | CircleShape) => (s.t === "rect" ? norm(s.name) : "");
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

export function buildModel(shapes: Shape[], units: Units): Model {
  const issues: ModelIssue[] = [];
  const warn = (text: string, ids: string[] = []) => issues.push({ level: "warn", text, ids });
  const note = (text: string, ids: string[] = []) => issues.push({ level: "note", text, ids });

  /* one slice per orientation */
  const frames = new Map<SliceView, SliceShape>();
  const ignored = new Set<string>();
  for (const s of shapes) {
    if (s.t !== "slice") continue;
    if (!frames.has(s.view)) frames.set(s.view, s);
    else {
      ignored.add(s.id);
      warn(`There are two ${VIEWS[s.view].label} slices. Only the first is used.`, [s.id]);
    }
  }
  if (!frames.size) return { solids: [], views: [], issues };

  const members = new Map<string, (RectShape | CircleShape)[]>();
  const loose: string[] = [];
  for (const s of shapes) {
    if (s.t !== "rect" && s.t !== "circle") continue;
    const f = sliceOf(s, shapes);
    if (!f) loose.push(s.id);
    else if (!ignored.has(f.id)) members.set(f.id, [...(members.get(f.id) || []), s]);
  }
  if (loose.length) note(`${plural(loose.length, "part sits", "parts sit")} outside every slice.`, loose);

  /* line the views up, and read each part's extent on the two axes its view can see */
  const parts: Part[] = [];
  const extents: { view: SliceView; iv: Iv }[][] = [[], [], []];
  for (const [view, f] of frames) {
    const list = members.get(f.id) || [];
    if (!list.length) {
      note(`The ${VIEWS[view].label} slice is empty.`, [f.id]);
      continue;
    }
    const def = VIEWS[view];
    // a hole goes through the smallest rect around it
    const holes = new Map<string, CircleShape[]>();
    const solid = list.filter((c) => {
      if (c.t !== "circle" || c.depth != null) return true;
      let host: RectShape | null = null;
      for (const r of list) {
        if (r.t !== "rect") continue;
        const t = (-(r.rot || 0) * Math.PI) / 180,
          dx = c.cx - r.cx,
          dy = c.cy - r.cy;
        const lx = Math.abs(dx * Math.cos(t) - dy * Math.sin(t)),
          ly = Math.abs(dx * Math.sin(t) + dy * Math.cos(t));
        if (lx + c.r < r.w / 2 && ly + c.r < r.h / 2 && (!host || r.w * r.h < host.w * host.h)) host = r;
      }
      if (!host) return true;
      holes.set(host.id, [...(holes.get(host.id) || []), c]);
      return false;
    });
    const boxes = solid.map((s) => bbox(s, shapes));
    const b: Box = {
      x0: Math.min(...boxes.map((q) => q.x0)),
      y0: Math.min(...boxes.map((q) => q.y0)),
      x1: Math.max(...boxes.map((q) => q.x1)),
      y1: Math.max(...boxes.map((q) => q.y1)),
    };
    const ox = (b.x0 + b.x1) / 2,
      oy = def.v.axis === 2 ? b.y0 : (b.y0 + b.y1) / 2;
    extents[def.u.axis].push({ view, iv: signed(def.u, b.x0 - ox, b.x1 - ox) });
    extents[def.v.axis].push({ view, iv: signed(def.v, b.y0 - oy, b.y1 - oy) });
    solid.forEach((s, i) => {
      const q = boxes[i],
        box = { x0: q.x0 - ox, y0: q.y0 - oy, x1: q.x1 - ox, y1: q.y1 - oy };
      const iv: (Iv | null)[] = [null, null, null];
      iv[def.u.axis] = signed(def.u, box.x0, box.x1);
      iv[def.v.axis] = signed(def.v, box.y0, box.y1);
      const round = (c: CircleShape) => ({ x: c.cx - ox, y: c.cy - oy, r: c.r });
      parts.push({
        s,
        name: nameOf(s),
        view,
        iv,
        box,
        outline: s.t === "rect" ? rectCorners(s).map((p) => ({ x: p.x - ox, y: p.y - oy })) : [],
        round: s.t === "circle" ? round(s) : null,
        holes: (holes.get(s.id) || []).map(round),
        done: false,
      });
    });
  }

  /* do the views agree on the overall size? */
  const AXIS = ["east to west", "north to south", "tall"];
  const span: (Iv | null)[] = extents.map((list, axis) => {
    if (!list.length) return null;
    const len = (e: { iv: Iv }) => e.iv[1] - e.iv[0];
    const lo = list.reduce((a, e) => (len(e) < len(a) ? e : a)),
      hi = list.reduce((a, e) => (len(e) > len(a) ? e : a));
    if (len(hi) - len(lo) > TOL)
      warn(`${VIEWS[hi.view].label} is ${fmtLen(len(hi), units)} ${AXIS[axis]} but ${VIEWS[lo.view].label} is ${fmtLen(len(lo), units)}, so parts may not line up.`, [
        frames.get(hi.view)!.id,
        frames.get(lo.view)!.id,
      ]);
    return hi.iv;
  });

  /* build solids */
  const solids = new Map<string, Solid>();
  const shaped = (p: Part) => !!p.round || p.holes.length > 0 || (p.s.t === "rect" && Math.abs((p.s.rot || 0) % 90) > 1e-6);
  const emit = (p: Part, depth: Iv, from: Part[], guessed: boolean) => {
    const def = VIEWS[p.view],
      iv = p.iv.slice() as Iv[];
    iv[def.n.axis] = depth;
    const key = iv.map((r) => r.map((v) => Math.round(v * 200)).join(":")).join("|");
    const ids = from.map((q) => q.s.id),
      had = solids.get(key);
    for (const q of from) q.done = true;
    if (had) {
      // the same part seen from another side; keep whichever outline says more
      for (const id of ids) if (!had.ids.includes(id)) had.ids.push(id);
      had.guessed &&= guessed;
      if (!had.name) had.name = (p.s.t === "rect" && p.s.name) || "";
      if (!shaped(p) || had.round || had.holes.length) return;
    }
    const [n0, n1] = signed(def.n, depth[0], depth[1]);
    const named = from.find((q) => q.name)?.s;
    solids.set(key, {
      key,
      name: had?.name || (named?.t === "rect" && named.name) || "",
      ids: had?.ids || ids,
      view: p.view,
      outline: p.outline,
      round: p.round,
      holes: p.holes,
      n0,
      n1,
      at: [iv[0][0], iv[1][0], iv[2][0]],
      size: [iv[0][1] - iv[0][0], iv[1][1] - iv[1][0], iv[2][1] - iv[2][0]],
      guessed: had ? had.guessed : guessed,
    });
  };

  const own = (p: Part) => p.s.depth != null;
  const partnered = new Set<Part>();
  for (let i = 0; i < parts.length; i++)
    for (let j = i + 1; j < parts.length; j++) {
      const p = parts[i],
        q = parts[j],
        pn = VIEWS[p.view].n.axis,
        qn = VIEWS[q.view].n.axis;
      if (pn === qn || (p.name && q.name && p.name !== q.name)) continue;
      const shared = (3 - pn - qn) as 0 | 1 | 2;
      if (!same(p.iv[shared]!, q.iv[shared]!)) continue;
      if (own(p) || own(q)) {
        // one of them already says how deep it is; the other is that same part from another side
        if (own(p)) partnered.add(q);
        if (own(q)) partnered.add(p);
        continue;
      }
      // a view along the third axis that shows parts of this name has the last word on where they are
      const name = p.name || q.name;
      const third = name ? parts.filter((r) => r.name === name && VIEWS[r.view].n.axis === shared) : [];
      if (third.length && !third.some((r) => same(r.iv[qn]!, p.iv[qn]!) && same(r.iv[pn]!, q.iv[pn]!))) continue;
      const [a, b] = shaped(q) && !shaped(p) ? [q, p] : [p, q];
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
    if (p.s.mirror && r) put(r[0] + setback, r[0] + setback + depth);
  };
  for (const p of parts) if (own(p)) place(p, p.s.setback ?? 0, p.s.depth!, false);

  const guesses: string[] = [];
  const known = [...solids.values()];
  for (const p of parts) {
    if (p.done || partnered.has(p)) continue;
    guesses.push(p.s.id);
    let setback = p.s.setback;
    if (setback == null) {
      // flush with the parts it touches: an apron between two legs sits at the legs' face
      const near = along(p)?.[1] ?? 0,
        n = VIEWS[p.view].n;
      setback = 0;
      for (const q of parts) {
        if (q === p || q.view !== p.view) continue;
        const touch = q.box.x0 <= p.box.x1 + TOL && q.box.x1 >= p.box.x0 - TOL && q.box.y0 <= p.box.y1 + TOL && q.box.y1 >= p.box.y0 - TOL;
        if (!touch) continue;
        const faces = known.filter((k) => k.ids.includes(q.s.id)).map((k) => signed(n, k.at[n.axis], k.at[n.axis] + k.size[n.axis])[1]);
        if (faces.length) setback = Math.max(setback, near - Math.max(...faces));
      }
    }
    place(p, setback, GUESS_DEPTH, true);
  }
  if (guesses.length)
    note(`${plural(guesses.length, "part is", "parts are")} seen from one direction only, so ${guesses.length === 1 ? "its" : "their"} depth is a guess. Set Depth, or draw ${guesses.length === 1 ? "it" : "them"} in another view.`, guesses);
  const unnamed = [...new Set([...solids.values()].filter((s) => !s.name && !s.round && !s.guessed).flatMap((s) => s.ids))];
  if (unnamed.length && frames.size > 1) note("Unnamed parts are paired by size alone. Give a part the same name in each view to be sure.", unnamed);

  return { solids: [...solids.values()], views: [...frames.keys()], issues };
}
