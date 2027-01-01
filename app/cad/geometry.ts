import { isView } from "./views.ts";
import type { BoardSide, Depth, DimPt, DimShape, Doc, NewShape, Pt, RectShape, Shape } from "./types.ts";

export const EPS = 1e-7;
export const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v));
export const rad = (d: number) => (d * Math.PI) / 180;
export const deg = (r: number) => (r * 180) / Math.PI;
export const dist = (a: Pt, b: Pt) => Math.hypot(a.x - b.x, a.y - b.y);
export const uid = () => Math.random().toString(36).slice(2, 10);
export const clone = <T>(o: T): T => JSON.parse(JSON.stringify(o));
export const find = (shapes: Shape[], id: string) => shapes.find((s) => s.id === id);

export type Box = { x0: number; y0: number; x1: number; y1: number };
export type Anchor = Pt & { key: string; kind: "end" | "mid" | "center" | "quad"; id?: string };
export type Seg = { a: Pt; b: Pt; ka: string; kb: string };

/** Counter-clockwise from the local bottom-left: c0 bottom-left, c1 bottom-right, c2 top-right, c3 top-left. */
export function rectCorners(s: { cx: number; cy: number; w: number; h: number; rot?: number }): Pt[] {
  const t = rad(s.rot || 0),
    c = Math.cos(t),
    n = Math.sin(t),
    hw = s.w / 2,
    hh = s.h / 2;
  return [
    [-hw, -hh],
    [hw, -hh],
    [hw, hh],
    [-hw, hh],
  ].map(([x, y]) => ({ x: s.cx + x * c - y * n, y: s.cy + x * n + y * c }));
}
export function toLocal(s: RectShape, p: Pt): Pt {
  const t = rad(-(s.rot || 0)),
    c = Math.cos(t),
    n = Math.sin(t),
    dx = p.x - s.cx,
    dy = p.y - s.cy;
  return { x: dx * c - dy * n, y: dx * n + dy * c };
}
/** Points other shapes and dimensions can attach to. */
export function anchors(s: Shape | NewShape): Anchor[] {
  if (s.t === "line")
    return [
      { key: "p0", x: s.x1, y: s.y1, kind: "end" },
      { key: "p1", x: s.x2, y: s.y2, kind: "end" },
      { key: "mid", x: (s.x1 + s.x2) / 2, y: (s.y1 + s.y2) / 2, kind: "mid" },
    ];
  if (s.t === "rect") {
    const c = rectCorners(s),
      out: Anchor[] = c.map((p, i) => ({ key: "c" + i, x: p.x, y: p.y, kind: "end" as const }));
    for (let i = 0; i < 4; i++) {
      const a = c[i],
        b = c[(i + 1) % 4];
      out.push({ key: "m" + i, x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, kind: "mid" });
    }
    out.push({ key: "ctr", x: s.cx, y: s.cy, kind: "center" });
    return out;
  }
  if (s.t === "circle")
    return [
      { key: "ctr", x: s.cx, y: s.cy, kind: "center" },
      { key: "q0", x: s.cx + s.r, y: s.cy, kind: "quad" },
      { key: "q1", x: s.cx, y: s.cy + s.r, kind: "quad" },
      { key: "q2", x: s.cx - s.r, y: s.cy, kind: "quad" },
      { key: "q3", x: s.cx, y: s.cy - s.r, kind: "quad" },
    ];
  return [];
}
export function anchorOf(s: Shape, key: string): Pt | null {
  const a = anchors(s).find((a) => a.key === key);
  return a ? { x: a.x, y: a.y } : null;
}
export function segmentsOf(s: Shape): Seg[] {
  if (s.t === "line") return [{ a: { x: s.x1, y: s.y1 }, b: { x: s.x2, y: s.y2 }, ka: "p0", kb: "p1" }];
  if (s.t === "rect") {
    const c = rectCorners(s);
    return c.map((p, i) => ({ a: p, b: c[(i + 1) % 4], ka: "c" + i, kb: "c" + ((i + 1) % 4) }));
  }
  return [];
}
export function closestOnSeg(p: Pt, a: Pt, b: Pt): Pt {
  const dx = b.x - a.x,
    dy = b.y - a.y,
    l2 = dx * dx + dy * dy;
  const t = l2 ? clamp(((p.x - a.x) * dx + (p.y - a.y) * dy) / l2, 0, 1) : 0;
  return { x: a.x + dx * t, y: a.y + dy * t };
}
export function distToSeg(p: Pt, a: Pt, b: Pt) {
  const c = closestOnSeg(p, a, b);
  return Math.hypot(p.x - c.x, p.y - c.y);
}
export function segIntersect(a: Pt, b: Pt, c: Pt, d: Pt): Pt | null {
  const rx = b.x - a.x,
    ry = b.y - a.y,
    sx = d.x - c.x,
    sy = d.y - c.y,
    den = rx * sy - ry * sx;
  if (Math.abs(den) < 1e-12) return null;
  const t = ((c.x - a.x) * sy - (c.y - a.y) * sx) / den,
    u = ((c.x - a.x) * ry - (c.y - a.y) * rx) / den;
  if (t < -1e-9 || t > 1 + 1e-9 || u < -1e-9 || u > 1 + 1e-9) return null;
  return { x: a.x + rx * t, y: a.y + ry * t };
}
export function boundsOf(pts: Pt[]): Box {
  const b = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
  for (const p of pts) {
    b.x0 = Math.min(b.x0, p.x);
    b.y0 = Math.min(b.y0, p.y);
    b.x1 = Math.max(b.x1, p.x);
    b.y1 = Math.max(b.y1, p.y);
  }
  return b;
}
export function normAng(a: number) {
  a = ((((a + 180) % 360) + 360) % 360) - 180;
  if (a === -180) a = 180;
  return a === 0 ? 0 : a;
}

/* a dimension point follows the shape it was snapped to, and stays put if that shape is gone */
export function resolvePt(pt: DimPt, shapes: Shape[]): Pt {
  if (pt.ref) {
    const s = find(shapes, pt.ref.id),
      a = s && anchorOf(s, pt.ref.key);
    if (a) return a;
  }
  return { x: pt.x, y: pt.y };
}
export function syncDims(shapes: Shape[]) {
  for (const d of shapes) {
    if (d.t !== "dim") continue;
    for (const k of ["a", "b"] as const) {
      const pt = d[k];
      if (!pt.ref) continue;
      const s = find(shapes, pt.ref.id),
        a = s && anchorOf(s, pt.ref.key);
      if (a) {
        pt.x = a.x;
        pt.y = a.y;
      } else delete pt.ref;
    }
  }
}
export type DimGeom = { A: Pt; B: Pt; P: Pt; Q: Pt; value: number };
export function dimGeom(d: Pick<DimShape, "a" | "b" | "mode" | "off">, shapes: Shape[]): DimGeom {
  const A = resolvePt(d.a, shapes),
    B = resolvePt(d.b, shapes);
  if (d.mode === "h") {
    const y = A.y + d.off;
    return { A, B, P: { x: A.x, y }, Q: { x: B.x, y }, value: Math.abs(B.x - A.x) };
  }
  if (d.mode === "v") {
    const x = A.x + d.off;
    return { A, B, P: { x, y: A.y }, Q: { x, y: B.y }, value: Math.abs(B.y - A.y) };
  }
  const L = dist(A, B) || 1e-9,
    nx = -(B.y - A.y) / L,
    ny = (B.x - A.x) / L;
  return {
    A,
    B,
    P: { x: A.x + nx * d.off, y: A.y + ny * d.off },
    Q: { x: B.x + nx * d.off, y: B.y + ny * d.off },
    value: dist(A, B),
  };
}
/* where the cursor sits decides what gets measured: above/below = horizontal, beside = vertical, else point to point */
export function dimFromCursor(A: Pt, B: Pt, c: Pt): { mode: DimShape["mode"]; off: number } {
  const x0 = Math.min(A.x, B.x),
    x1 = Math.max(A.x, B.x),
    y0 = Math.min(A.y, B.y),
    y1 = Math.max(A.y, B.y);
  let mode: DimShape["mode"] = "aligned";
  if (y1 - y0 < EPS) mode = "h";
  else if (x1 - x0 < EPS) mode = "v";
  else if (c.x >= x0 && c.x <= x1 && (c.y > y1 || c.y < y0)) mode = "h";
  else if (c.y >= y0 && c.y <= y1 && (c.x > x1 || c.x < x0)) mode = "v";
  if (mode === "h") return { mode, off: c.y - A.y };
  if (mode === "v") return { mode, off: c.x - A.x };
  const L = dist(A, B) || 1e-9,
    nx = -(B.y - A.y) / L,
    ny = (B.x - A.x) / L;
  return { mode, off: (c.x - A.x) * nx + (c.y - A.y) * ny };
}

export type TextWidth = (s: { text: string; size: number }) => number;
/** A rough width for text when no canvas is around to measure it. */
export const approxTextW: TextWidth = (s) => s.text.length * s.size * 0.55;

export function bbox(s: Shape, shapes: Shape[], textW: TextWidth = approxTextW): Box {
  switch (s.t) {
    case "line":
      return { x0: Math.min(s.x1, s.x2), y0: Math.min(s.y1, s.y2), x1: Math.max(s.x1, s.x2), y1: Math.max(s.y1, s.y2) };
    case "rect":
    case "slice":
      return boundsOf(rectCorners(s));
    case "circle":
      return { x0: s.cx - s.r, y0: s.cy - s.r, x1: s.cx + s.r, y1: s.cy + s.r };
    case "dim": {
      const g = dimGeom(s, shapes);
      return boundsOf([g.A, g.B, g.P, g.Q]);
    }
    case "text":
      return { x0: s.x, y0: s.y - s.size * 0.22, x1: s.x + textW(s), y1: s.y + s.size * 0.8 };
  }
}
export function docBounds(list: Shape[], shapes: Shape[], textW?: TextWidth): Box | null {
  let b: Box | null = null;
  for (const s of list) {
    const bb = bbox(s, shapes, textW);
    if (!b) b = { ...bb };
    else {
      b.x0 = Math.min(b.x0, bb.x0);
      b.y0 = Math.min(b.y0, bb.y0);
      b.x1 = Math.max(b.x1, bb.x1);
      b.y1 = Math.max(b.y1, bb.y1);
    }
  }
  return b;
}
export function translate(s: Shape, dx: number, dy: number, shapes: Shape[]) {
  switch (s.t) {
    case "line":
      s.x1 += dx;
      s.y1 += dy;
      s.x2 += dx;
      s.y2 += dy;
      break;
    case "rect":
    case "circle":
    case "slice":
      s.cx += dx;
      s.cy += dy;
      break;
    case "text":
      s.x += dx;
      s.y += dy;
      break;
    case "dim":
      for (const k of ["a", "b"] as const) {
        const pt = s[k];
        if (pt.ref && find(shapes, pt.ref.id)) continue;
        pt.x += dx;
        pt.y += dy;
      }
      break;
  }
}
/** A plank of fixed width whose edge runs from p0 to p1. */
export function makeBoard(p0: Pt, p1: Pt, width: number, side: BoardSide): Omit<RectShape, "id"> {
  const L = dist(p0, p1),
    ang = Math.atan2(p1.y - p0.y, p1.x - p0.x);
  const k = side === "left" ? 0.5 : side === "right" ? -0.5 : 0;
  const cx = (p0.x + p1.x) / 2 - Math.sin(ang) * width * k,
    cy = (p0.y + p1.y) / 2 + Math.cos(ang) * width * k;
  let r = ((deg(ang) % 360) + 360) % 360,
    w = L,
    hgt = width,
    rot: number;
  const near = (a: number) => Math.abs(r - a) < 1e-6;
  if (near(0) || near(180) || near(360)) rot = 0;
  else if (near(90) || near(270)) {
    rot = 0;
    w = width;
    hgt = L;
  } else {
    if (r > 90 && r <= 270) r -= 180;
    else if (r > 270) r -= 360;
    rot = r;
  }
  return { t: "rect", cx, cy, w, h: hgt, rot, fill: true };
}

/* ----- offset: a parallel copy of a straight edge, or a concentric copy of a circle ----- */
export type EdgeSrc =
  | { kind: "seg"; a: Pt; b: Pt; id: string }
  | { kind: "circle"; cx: number; cy: number; r: number; id: string };
/** Signed distance from the source: left of a line's direction is positive, outside a circle is positive. */
export function offsetSigned(src: EdgeSrc, p: Pt) {
  if (src.kind === "circle") return Math.hypot(p.x - src.cx, p.y - src.cy) - src.r;
  const L = dist(src.a, src.b) || 1e-9;
  return ((p.y - src.a.y) * (src.b.x - src.a.x) - (p.x - src.a.x) * (src.b.y - src.a.y)) / L;
}
export function offsetShape(src: EdgeSrc, d: number): NewShape | null {
  if (src.kind === "circle") {
    const r = src.r + d;
    return r > 1e-4 ? { t: "circle", cx: src.cx, cy: src.cy, r } : null;
  }
  const L = dist(src.a, src.b) || 1e-9,
    nx = -(src.b.y - src.a.y) / L,
    ny = (src.b.x - src.a.x) / L;
  return { t: "line", x1: src.a.x + nx * d, y1: src.a.y + ny * d, x2: src.b.x + nx * d, y2: src.b.y + ny * d };
}

/* ================= the drawing as data ================= */
export function normalizeDoc(d: any): Doc {
  const out: Doc = { name: "Untitled drawing", units: "in", shapes: [], example: false };
  if (!d || typeof d !== "object") return out;
  if (typeof d.name === "string") out.name = d.name.slice(0, 80);
  if (d.units === "mm") out.units = "mm";
  out.example = d.example === true;
  if (typeof d.rev === "string") out.rev = d.rev;
  if (Number.isFinite(d.savedAt)) out.savedAt = d.savedAt;
  const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
  const pt = (p: any): DimPt | null => {
    if (!p || !num(p.x) || !num(p.y)) return null;
    const o: DimPt = { x: p.x, y: p.y };
    if (p.ref && typeof p.ref.id === "string" && typeof p.ref.key === "string") o.ref = { id: p.ref.id, key: p.ref.key };
    return o;
  };
  const depth = (s: any): Depth => ({
    ...(num(s.depth) && s.depth > 0 ? { depth: s.depth } : {}),
    ...(num(s.setback) && s.setback >= 0 ? { setback: s.setback } : {}),
    ...(s.mirror === true ? { mirror: true } : {}),
  });
  const text = <K extends string>(key: K, v: unknown) => (typeof v === "string" && v.trim() ? { [key]: v.trim().slice(0, 120) } : {}) as { [P in K]?: string };
  const ids = new Set<string>();
  for (const s of Array.isArray(d.shapes) ? d.shapes.slice(0, 5000) : []) {
    if (!s || typeof s !== "object") continue;
    let o: NewShape | null = null;
    if (s.t === "line" && num(s.x1) && num(s.y1) && num(s.x2) && num(s.y2)) o = { t: "line", x1: s.x1, y1: s.y1, x2: s.x2, y2: s.y2 };
    else if (s.t === "rect" && num(s.cx) && num(s.cy) && num(s.w) && num(s.h) && s.w > 0 && s.h > 0) {
      const r: Omit<RectShape, "id"> = { t: "rect", cx: s.cx, cy: s.cy, w: s.w, h: s.h, rot: num(s.rot) ? s.rot : 0, fill: s.fill !== false, ...depth(s) };
      if (typeof s.name === "string" && s.name) r.name = s.name.slice(0, 120);
      o = r;
    } else if (s.t === "circle" && num(s.cx) && num(s.cy) && num(s.r) && s.r > 0) o = { t: "circle", cx: s.cx, cy: s.cy, r: s.r, ...depth(s), ...text("name", s.name) };
    else if (s.t === "slice" && num(s.cx) && num(s.cy) && num(s.w) && num(s.h) && s.w > 0 && s.h > 0 && isView(s.view))
      o = { t: "slice", cx: s.cx, cy: s.cy, w: s.w, h: s.h, view: s.view, ...text("name", s.name), ...text("piece", s.piece) };
    else if (s.t === "dim") {
      const a = pt(s.a),
        b = pt(s.b);
      if (a && b && num(s.off)) o = { t: "dim", a, b, mode: s.mode === "h" || s.mode === "v" ? s.mode : "aligned", off: s.off };
    } else if (s.t === "text" && num(s.x) && num(s.y) && num(s.size) && s.size > 0 && typeof s.text === "string" && s.text)
      o = { t: "text", x: s.x, y: s.y, size: s.size, text: s.text.slice(0, 200) };
    if (!o) continue;
    let id = typeof s.id === "string" && s.id.length && s.id.length <= 40 ? s.id : uid();
    while (ids.has(id)) id = uid();
    ids.add(id);
    out.shapes.push({ ...o, id } as Shape);
  }
  return out;
}

/** A 60 × 24 × 34 in bench: 4×4 legs, 2×4 aprons and stretchers, a doubled plywood top. Sliced for 3D. */
export function exampleDoc(): Doc {
  const S: Shape[] = [];
  let n = 0;
  const R = (name: string, x0: number, y0: number, x1: number, y1: number, into: Depth = {}) => {
    const s: RectShape = { id: "ex" + ++n, t: "rect", cx: (x0 + x1) / 2, cy: (y0 + y1) / 2, w: x1 - x0, h: y1 - y0, rot: 0, fill: true, name, ...into };
    S.push(s);
    return s;
  };
  const P = (s: Shape, key: string): DimPt => {
    const a = anchorOf(s, key)!;
    return { x: a.x, y: a.y, ref: { id: s.id, key } };
  };
  const D = (a: DimPt, b: DimPt, mode: DimShape["mode"], off: number) => S.push({ id: "ex" + ++n, t: "dim", a, b, mode, off });
  S.push({ id: "ex" + ++n, t: "slice", cx: 27.5, cy: 12.5, w: 81, h: 61, view: "south" });
  S.push({ id: "ex" + ++n, t: "slice", cx: 88, cy: 12.5, w: 32, h: 61, view: "east" });
  // the rails run between the legs, so the other view can't show how thick they are
  const longRail = { depth: 1.5, setback: 2, mirror: true },
    shortRail = { depth: 1.5, setback: 3, mirror: true };
  S.push({ id: "ex" + ++n, t: "line", x1: -8, y1: 0, x2: 108, y2: 0 });
  const top = R("Top", 0, 32.5, 60, 34),
    legL = R("Leg", 3, 0, 6.5, 32.5),
    legR = R("Leg", 53.5, 0, 57, 32.5);
  R("Long apron", 6.5, 29, 53.5, 32.5, longRail);
  const str = R("Long stretcher", 6.5, 6, 53.5, 9.5, longRail);
  R("Shelf", 6.5, 9.5, 53.5, 10.25, { depth: 20, setback: 2 });
  const top2 = R("Top", 76, 32.5, 100, 34),
    leg3 = R("Leg", 78, 0, 81.5, 32.5),
    leg4 = R("Leg", 94.5, 0, 98, 32.5);
  R("Short apron", 81.5, 29, 94.5, 32.5, shortRail);
  R("Short stretcher", 81.5, 6, 94.5, 9.5, shortRail);
  D(P(top, "c3"), P(top, "c2"), "h", 5);
  D(P(legL, "c0"), P(top, "c3"), "v", -8);
  D(P(legL, "c1"), P(legR, "c0"), "h", -5);
  D(P(legR, "c0"), P(str, "c1"), "v", 9);
  D(P(top2, "c3"), P(top2, "c2"), "h", 5);
  D(P(leg3, "c1"), P(leg4, "c0"), "h", -5);
  S.push({ id: "ex" + ++n, t: "text", x: 24, y: -14, text: "FRONT", size: 3 });
  S.push({ id: "ex" + ++n, t: "text", x: 84, y: -14, text: "SIDE", size: 3 });
  return { name: "Example workbench", units: "in", shapes: S, example: true };
}
