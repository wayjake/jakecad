/*
 * The drafting engine: canvas drawing, snapping, tools, history and persistence.
 *
 * Framework-free on purpose. It owns all the fast-changing state (camera, pointer, the gesture in progress)
 * and draws straight to the canvas. React renders the chrome around it from getUI(), a cached snapshot
 * that changes only when something the chrome shows has changed (subscribe/emit). The status-bar readout,
 * which changes on every pointer move, has its own channel (subscribeReadout/getReadout).
 *
 * The MCP reaches the drawing through `core` (see commands.ts), so a change made by Claude goes through
 * the same history, dimension sync and autosave as one made by hand.
 */
import * as G from "./geometry.ts";
import { clamp, clone, deg, dist, EPS, rad, uid, type Anchor, type EdgeSrc } from "./geometry.ts";
import { bare as bareU, fmtAng, fmtField as fmtFieldU, fmtLen as fmtLenU, GRID_IN, GRID_MM, MM, parseLen, trimNum } from "./units.ts";
import { buildModel, pieceOf, sliceOf, type Model } from "./model.ts";
import type { BoardSide, Doc, Layout, NewShape, Pt, RectShape, Shape, SliceShape, SliceView, Tool, Units } from "./types.ts";
import { freeView, isView, VIEW_ORDER, VIEWS } from "./views.ts";

const LS_DOC = "jakecad:doc:v1";
const LS_PREFS = "jakecad:prefs:v1";
const SNAP_PX = 10,
  ALIGN_PX = 6,
  HIT_PX = 6,
  RULER = 20;
const MIN_Z = 0.4,
  MAX_Z = 600;
const FLASH_MS = 1600;

/* ================= what the chrome sees ================= */
export type FieldView = {
  k: string;
  label: string;
  type: "len" | "ang" | "text" | "bool" | "ro" | "choice";
  wide: boolean;
  value: string | boolean;
  unit?: string;
  placeholder?: string;
  tip?: string;
  options?: { value: string; label: string }[];
};
export type InspectorView =
  | { mode: "none" }
  | { mode: "multi"; count: number; size: string }
  | { mode: "one"; id: string; kind: string; fields: FieldView[] };
export type PartRow = { key: string; count: number; name: string; size: string; ids: string[] };
export type LinkState = { status: "off" | "connecting" | "live"; agents: number };
export type UIState = {
  tool: Tool;
  units: Units;
  docName: string;
  canUndo: boolean;
  canRedo: boolean;
  objSnap: boolean;
  sizes: boolean;
  gridStep: string;
  example: boolean;
  boardW: number;
  boardChips: { value: number; label: string; tip: string; active: boolean }[];
  boardCustom: string;
  boardSide: BoardSide;
  offsetText: string;
  hint: string;
  sync: { text: string; tip: string };
  inspector: InspectorView;
  inspectorOpen: boolean;
  parts: PartRow[];
  toast: { id: number; msg: string; actions: string[] } | null;
  link: LinkState;
  activity: string | null;
  layout: Layout;
  /** The orientation the next slice will get. */
  sliceView: SliceView;
  /** The piece it will belong to, and the pieces there are. */
  slicePiece: string;
  pieces: string[];
  selection: string[];
  /** Null while the 3D view is closed. Keeps its identity until the model really changes. */
  model: Model | null;
  /** Dimension labels in the 3D view. */
  modelDims: boolean;
};

type Prefs = {
  modelDims: boolean;
  layout: Layout;
  stepIn: number | "auto" | "off";
  stepMm: number | "auto" | "off";
  objSnap: boolean;
  sizes: boolean;
  boardW: number;
  boardSide: BoardSide;
  inspector: boolean | null;
  offsetDist: number;
};

type Snap = Pt & { kind: string | null; ref?: { id: string; key: string } | null; guides: { a: Pt; b?: Pt }[]; seg?: any };

export type RenderOptions = { maxWidth?: number; maxHeight?: number; highlight?: string[]; labels?: boolean };

export type Editor = ReturnType<typeof createEditor>;

export function createEditor(canvas: HTMLCanvasElement, stage: HTMLElement, textInput: HTMLInputElement) {
  /* ================= state ================= */
  let doc: Doc = { name: "Untitled drawing", units: "in", shapes: [], example: false };
  const prefs: Prefs = { modelDims: true, layout: "sheet", stepIn: "auto", stepMm: "auto", objSnap: true, sizes: false, boardW: 1.5, boardSide: "left", inspector: null, offsetDist: 0 };
  const cam = { x: 36, y: 18, z: 8 }; // world point at the canvas center, pixels per inch
  let tool: Tool = "select";
  let sel = new Set<string>();
  let op: any = null; // the gesture in progress (drawing, moving, resizing, box-select)
  let nav: any = null; // pan or pinch in progress
  let typed = ""; // numbers typed while drawing
  let curSnap: any = null,
    hover: string | null = null,
    hoverHandle: { id: string; key: string } | null = null,
    hoverEdge: EdgeSrc | null = null,
    editing: { id: string | null; x: number; y: number; size: number } | null = null;
  let spaceDown = false;
  let sliceView: SliceView = "south",
    slicePiece = "";
  const mouse = { sx: 0, sy: 0, wx: 0, wy: 0, inside: false };
  const pointers = new Map<number, { sx: number; sy: number }>();
  const hist = { past: [] as string[], future: [] as string[] };
  let link: LinkState = { status: "off", agents: 0 };
  let activity: string | null = null,
    activityTimer = 0;
  const flashes = new Map<string, number>(); // shape id -> time the highlight ends

  let ctx = canvas.getContext("2d")!;
  const measureCtx = document.createElement("canvas").getContext("2d")!;
  let W = 300,
    H = 150,
    dpr = 1,
    UI = 1;
  let C: Record<string, string> = {};
  let raf = 0;

  /* ================= the chrome store ================= */
  const listeners = new Set<() => void>();
  const readoutListeners = new Set<() => void>();
  let uiVersion = 0,
    uiCache: UIState | null = null,
    uiCacheV = -1,
    notifyQueued = false;
  let readout = "";
  function emit() {
    uiVersion++;
    if (notifyQueued) return;
    notifyQueued = true;
    queueMicrotask(() => {
      notifyQueued = false;
      for (const l of listeners) l();
    });
  }
  const updateHint = emit,
    updateButtons = emit,
    updateExample = emit,
    renderParts = emit,
    renderStepSelect = emit,
    renderBoardOpts = emit,
    renderOffsetOpts = emit,
    setSync = emit;
  const renderInspector = (_force?: boolean) => emit();

  /* ================= wrappers over the pure geometry ================= */
  const byId = (id: string) => doc.shapes.find((s) => s.id === id);
  const bbox = (s: Shape) => G.bbox(s, doc.shapes, textW);
  const docBounds = (list?: Shape[]) => G.docBounds(list || doc.shapes, doc.shapes, textW);
  const dimGeom = (d: Parameters<typeof G.dimGeom>[0]) => G.dimGeom(d, doc.shapes);
  const resolvePt = (pt: { x: number; y: number; ref?: { id: string; key: string } }) => G.resolvePt(pt, doc.shapes);
  const syncDims = () => G.syncDims(doc.shapes);
  const translate = (s: Shape, dx: number, dy: number) => G.translate(s, dx, dy, doc.shapes);
  const { anchors, anchorOf, segmentsOf, closestOnSeg, distToSeg, segIntersect, boundsOf, normAng, rectCorners, toLocal, makeBoard, offsetShape, offsetSigned, dimFromCursor } = G;
  const bare = (v: number) => bareU(v, doc.units);
  const fmtLen = (v: number) => fmtLenU(v, doc.units);
  const fmtField = (v: number) => fmtFieldU(v, doc.units);
  const selList = () => [...sel].map(byId).filter(Boolean) as Shape[];
  /** The list, then whatever is drawn inside any slice in it: a slice moves and copies with its contents. */
  function withContents(list: Shape[]): Shape[] {
    const frames = new Set(list.filter((s) => s.t === "slice").map((s) => s.id));
    if (!frames.size) return list;
    const out = new Set(list);
    for (const s of doc.shapes) {
      const f = sliceOf(s, doc.shapes);
      if (f && frames.has(f.id)) out.add(s);
    }
    return [...out];
  }

  function gridSteps() {
    const t = doc.units === "mm" ? GRID_MM : GRID_IN;
    for (const [mi, ma] of t) if (mi * cam.z >= 9) return { minor: mi, major: ma };
    const l = t[t.length - 1];
    return { minor: l[0], major: l[1] };
  }
  function snapStep() {
    const v = doc.units === "mm" ? prefs.stepMm : prefs.stepIn;
    if (v === "off") return 0;
    if (v === "auto" || !Number.isFinite(+v)) return gridSteps().minor;
    return doc.units === "mm" ? +v / MM : +v;
  }

  /* ================= geometry ================= */
  const w2s = (p: Pt) => ({ x: W / 2 + (p.x - cam.x) * cam.z, y: H / 2 - (p.y - cam.y) * cam.z });
  const s2w = (sx: number, sy: number) => ({ x: cam.x + (sx - W / 2) / cam.z, y: cam.y - (sy - H / 2) / cam.z });

  const textWCache = new Map<string, number>();
  function textW(s: { text: string; size: number }) {
    let m = textWCache.get(s.text);
    if (m === undefined) {
      measureCtx.font = "500 100px " + (C.fontBody || "sans-serif");
      m = measureCtx.measureText(s.text).width / 100;
      textWCache.set(s.text, m);
    }
    return m * s.size;
  }

  function pickEdge(p: Pt, px?: number): EdgeSrc | null {
    let best: EdgeSrc | null = null,
      bd = (px || 8) / cam.z;
    for (let i = doc.shapes.length - 1; i >= 0; i--) {
      const s = doc.shapes[i];
      if (s.t === "line" || s.t === "rect") {
        for (const sg of segmentsOf(s)) {
          const d = distToSeg(p, sg.a, sg.b);
          if (d < bd) {
            bd = d;
            best = { kind: "seg", a: { x: sg.a.x, y: sg.a.y }, b: { x: sg.b.x, y: sg.b.y }, id: s.id };
          }
        }
      } else if (s.t === "circle") {
        const d = Math.abs(Math.hypot(p.x - s.cx, p.y - s.cy) - s.r);
        if (d < bd) {
          bd = d;
          best = { kind: "circle", cx: s.cx, cy: s.cy, r: s.r, id: s.id };
        }
      }
    }
    return best;
  }

  /* ================= hit testing ================= */
  function hitShape(s: Shape | NewShape, p: Pt, tol: number) {
    switch (s.t) {
      case "line":
        return distToSeg(p, { x: s.x1, y: s.y1 }, { x: s.x2, y: s.y2 }) <= tol;
      case "rect": {
        const l = toLocal(s as RectShape, p),
          hw = s.w / 2,
          hh = s.h / 2;
        const outer = Math.abs(l.x) <= hw + tol && Math.abs(l.y) <= hh + tol;
        if (s.fill !== false || !outer) return outer;
        return !(Math.abs(l.x) < hw - tol && Math.abs(l.y) < hh - tol);
      }
      case "circle": {
        const d = Math.hypot(p.x - s.cx, p.y - s.cy);
        return Math.abs(d - s.r) <= tol || (s.r * cam.z < 14 && d <= s.r + tol);
      }
      case "dim": {
        const g = dimGeom(s);
        if (distToSeg(p, g.P, g.Q) <= tol) return true;
        return dist(p, { x: (g.P.x + g.Q.x) / 2, y: (g.P.y + g.Q.y) / 2 }) <= 14 / cam.z;
      }
      case "text": {
        const b = bbox(s as Shape);
        return p.x >= b.x0 - tol && p.x <= b.x1 + tol && p.y >= b.y0 - tol && p.y <= b.y1 + tol;
      }
      case "slice": {
        // the frame and its name tab, never the inside
        const dx = Math.abs(p.x - s.cx) - s.w / 2,
          dy = Math.abs(p.y - s.cy) - s.h / 2;
        if (Math.max(dx, dy) <= tol && Math.max(dx, dy) >= -tol) return true;
        const q = w2s(p),
          t = sliceTab(s);
        return q.x >= t.x && q.x <= t.x + t.w && q.y >= t.y && q.y <= t.y + t.h;
      }
    }
    return false;
  }
  /* thin things (dimensions, labels, lines, circles) win over filled parts; among parts the smallest wins; slices come last */
  function pick(p: Pt): Shape | null {
    const tol = HIT_PX / cam.z;
    for (let i = doc.shapes.length - 1; i >= 0; i--) {
      const s = doc.shapes[i];
      if (s.t !== "rect" && s.t !== "slice" && hitShape(s, p, tol)) return s;
    }
    let best: Shape | null = null,
      area = Infinity;
    for (let i = doc.shapes.length - 1; i >= 0; i--) {
      const s = doc.shapes[i];
      if (s.t === "rect" && hitShape(s, p, tol) && s.w * s.h < area) {
        best = s;
        area = s.w * s.h;
      }
    }
    return best || doc.shapes.findLast((s) => s.t === "slice" && hitShape(s, p, tol)) || null;
  }
  type Handle = Pt & { key: string; round?: boolean; stem?: Pt };
  function handlesOf(s: Shape): Handle[] {
    const out: Handle[] = [];
    if (s.t === "line") out.push({ key: "p0", x: s.x1, y: s.y1 }, { key: "p1", x: s.x2, y: s.y2 });
    else if (s.t === "rect" || s.t === "slice") {
      const c = rectCorners(s);
      c.forEach((p, i) => out.push({ key: "c" + i, x: p.x, y: p.y }));
      for (let i = 0; i < 4; i++) {
        const a = c[i],
          b = c[(i + 1) % 4];
        if (dist(a, b) * cam.z >= 30) out.push({ key: "m" + i, x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
      }
      if (s.t === "slice") return out;
      const t = rad(s.rot || 0),
        off = s.h / 2 + 24 / cam.z;
      out.push({
        key: "rot",
        x: s.cx - Math.sin(t) * off,
        y: s.cy + Math.cos(t) * off,
        round: true,
        stem: { x: s.cx - (Math.sin(t) * s.h) / 2, y: s.cy + (Math.cos(t) * s.h) / 2 },
      });
    } else if (s.t === "circle") {
      for (const a of anchors(s)) if (a.kind === "quad") out.push({ key: a.key, x: a.x, y: a.y });
    } else if (s.t === "dim") {
      const g = dimGeom(s);
      out.push({ key: "a", x: g.A.x, y: g.A.y }, { key: "b", x: g.B.x, y: g.B.y }, { key: "off", x: (g.P.x + g.Q.x) / 2, y: (g.P.y + g.Q.y) / 2, round: true });
    }
    return out;
  }
  function hitHandle(sx: number, sy: number, r: number) {
    if (tool !== "select" || sel.size !== 1) return null;
    const s = byId([...sel][0]);
    if (!s) return null;
    let best: { id: string; key: string } | null = null,
      bd = r;
    for (const hd of handlesOf(s)) {
      const q = w2s(hd),
        d = Math.hypot(q.x - sx, q.y - sy);
      if (d <= bd) {
        bd = d;
        best = { id: s.id, key: hd.key };
      }
    }
    return best;
  }

  /* ================= snapping ================= */
  /* Order of preference: a point on a part, an intersection, an edge, alignment with another point, the grid. */
  type SnapOpts = { free?: boolean; gridOnly?: boolean; pointOnly?: boolean; from?: Pt | null; constrain?: boolean; exclude?: Set<string>; extra?: Anchor[] };
  function snapPoint(raw: Pt, o: SnapOpts = {}): Snap {
    const tol = SNAP_PX / cam.z,
      atol = ALIGN_PX / cam.z;
    const res: Snap = { x: raw.x, y: raw.y, kind: null, ref: null, guides: [], seg: null };
    const step = o.free ? 0 : snapStep();
    const useObj = prefs.objSnap && !o.free && !o.gridOnly;
    const from = o.from || null;
    const grid = (v: number) => (step ? Math.round(v / step) * step : v);
    let pts: Anchor[] = [];
    if (useObj) {
      for (const s of doc.shapes) {
        if (s.t === "dim" || s.t === "text" || (o.exclude && o.exclude.has(s.id))) continue;
        for (const a of anchors(s)) {
          a.id = s.id;
          pts.push(a);
        }
      }
      if (o.extra) pts = pts.concat(o.extra);
    }
    const nearest = () => {
      let best: Anchor | null = null,
        bd = tol;
      for (const p of pts) {
        const d = Math.hypot(p.x - raw.x, p.y - raw.y);
        if (d < bd) {
          bd = d;
          best = p;
        }
      }
      return best;
    };
    const finish = () => {
      for (const g of res.guides) g.b = { x: res.x, y: res.y };
      return res;
    };
    const axis = (ax: "x" | "y") => {
      const v = raw[ax];
      if (useObj) {
        if (from && Math.abs(v - from[ax]) < atol) {
          res.guides.push({ a: { x: from.x, y: from.y } });
          return from[ax];
        }
        let best: Anchor | null = null,
          bd = atol;
        for (const p of pts) {
          if (p.kind !== "end" && p.kind !== "center") continue;
          const d = Math.abs(p[ax] - v);
          if (d < bd) {
            bd = d;
            best = p;
          }
        }
        // lining up with a distant point only wins when it is at least as close as the grid line
        if (best && (!step || bd <= Math.abs(grid(v) - v) + 1e-9)) {
          res.guides.push({ a: { x: best.x, y: best.y } });
          return best[ax];
        }
      }
      return grid(v);
    };

    if (o.constrain && from) {
      // Shift: stay on a 45° ray from the start point
      const q = Math.round(Math.atan2(raw.y - from.y, raw.x - from.x) / (Math.PI / 4)) * (Math.PI / 4);
      const z0 = (v: number) => (Math.abs(v) < 1e-9 ? 0 : v),
        ux = z0(Math.cos(q)),
        uy = z0(Math.sin(q));
      let t = (raw.x - from.x) * ux + (raw.y - from.y) * uy;
      const best = nearest();
      if (best) {
        t = (best.x - from.x) * ux + (best.y - from.y) * uy;
        res.guides.push({ a: { x: best.x, y: best.y } });
        res.kind = "level";
      } else if (step) {
        if (uy === 0) t = (grid(from.x + ux * t) - from.x) * ux;
        else if (ux === 0) t = (grid(from.y + uy * t) - from.y) * uy;
        else t = Math.round(t / step) * step;
      }
      res.x = from.x + ux * t;
      res.y = from.y + uy * t;
      res.kind = res.kind || "lock";
      return finish();
    }

    if (useObj) {
      const best = nearest();
      if (best) {
        res.x = best.x;
        res.y = best.y;
        res.kind = best.kind;
        if (best.id) res.ref = { id: best.id, key: best.key };
        return res;
      }
      if (o.pointOnly) return res;
      const near: { d: number; c: Pt; sg?: G.Seg; id: string }[] = [];
      for (const s of doc.shapes) {
        if (o.exclude && o.exclude.has(s.id)) continue;
        if (s.t === "line" || s.t === "rect") {
          for (const sg of segmentsOf(s)) {
            const c = closestOnSeg(raw, sg.a, sg.b),
              d = Math.hypot(c.x - raw.x, c.y - raw.y);
            if (d < tol) near.push({ d, c, sg, id: s.id });
          }
        } else if (s.t === "circle") {
          const d0 = Math.hypot(raw.x - s.cx, raw.y - s.cy);
          if (d0 > 1e-9 && Math.abs(d0 - s.r) < tol)
            near.push({ d: Math.abs(d0 - s.r), c: { x: s.cx + ((raw.x - s.cx) / d0) * s.r, y: s.cy + ((raw.y - s.cy) / d0) * s.r }, id: s.id });
        }
      }
      if (near.length > 1) {
        let bi: Pt | null = null,
          bd = tol;
        for (let i = 0; i < near.length; i++)
          for (let j = i + 1; j < near.length; j++) {
            const A = near[i].sg,
              B = near[j].sg;
            if (!A || !B) continue;
            const X = segIntersect(A.a, A.b, B.a, B.b);
            if (!X) continue;
            const d = Math.hypot(X.x - raw.x, X.y - raw.y);
            if (d < bd) {
              bd = d;
              bi = X;
            }
          }
        if (bi) {
          res.x = bi.x;
          res.y = bi.y;
          res.kind = "x";
          return res;
        }
      }
      if (near.length) {
        near.sort((a, b) => a.d - b.d);
        const n = near[0];
        res.kind = "edge";
        if (n.sg) {
          res.seg = { id: n.id, sg: n.sg };
          const { a, b } = n.sg; // along a level or plumb edge the free direction still snaps
          if (Math.abs(a.y - b.y) < EPS) {
            res.y = a.y;
            res.x = clamp(axis("x"), Math.min(a.x, b.x), Math.max(a.x, b.x));
            return finish();
          }
          if (Math.abs(a.x - b.x) < EPS) {
            res.x = a.x;
            res.y = clamp(axis("y"), Math.min(a.y, b.y), Math.max(a.y, b.y));
            return finish();
          }
        }
        res.x = n.c.x;
        res.y = n.c.y;
        return res;
      }
    } else if (o.pointOnly) return res;

    res.x = axis("x");
    res.y = axis("y");
    res.kind = res.guides.length ? "align" : step ? "grid" : null;
    return finish();
  }

  /* ================= drawing ================= */
  function hexA(hex: string, a: number) {
    let x = String(hex).trim().replace("#", "");
    if (x.length === 3)
      x = x
        .split("")
        .map((c) => c + c)
        .join("");
    const n = parseInt(x, 16) || 0;
    return "rgba(" + ((n >> 16) & 255) + "," + ((n >> 8) & 255) + "," + (n & 255) + "," + a + ")";
  }
  function readColors() {
    const cs = getComputedStyle(document.documentElement),
      v = (n: string) => cs.getPropertyValue(n).trim();
    C = {
      paper: v("--color-paper"),
      ink: v("--color-ink"),
      muted: v("--color-muted"),
      chrome: v("--color-chrome"),
      line: v("--color-line"),
      accent: v("--color-accent"),
      dim: v("--color-dim"),
      claude: v("--color-claude"),
      gridMinor: hexA(v("--color-grid"), parseFloat(v("--grid-a")) || 0.15),
      gridMajor: hexA(v("--color-grid"), parseFloat(v("--grid-b")) || 0.35),
      axis: hexA(v("--color-grid"), 0.75),
      wood: hexA(v("--color-wood"), parseFloat(v("--wood-a")) || 0.4),
      fontBody: v("--font-sans") || "sans-serif",
      fontDisplay: v("--font-display") || "sans-serif",
    };
  }
  const PRINT = {
    paper: "#ffffff",
    ink: "#16201a",
    muted: "#5a685d",
    chrome: "#ffffff",
    line: "#c9d0b8",
    accent: "#d4470c",
    dim: "#1c4e9e",
    claude: "#c15f3c",
    gridMinor: "rgba(0,0,0,0)",
    gridMajor: "rgba(0,0,0,0)",
    axis: "rgba(0,0,0,0)",
    wood: "rgba(214,165,92,.42)",
  };

  function requestDraw() {
    if (!raf)
      raf = requestAnimationFrame(() => {
        raf = 0;
        draw();
      });
  }

  function drawGrid() {
    const g = gridSteps(),
      a = s2w(0, H),
      b = s2w(W, 0);
    const lines = (step: number, color: string) => {
      ctx.beginPath();
      ctx.strokeStyle = color;
      ctx.lineWidth = 1;
      const i0 = Math.ceil(a.x / step),
        i1 = Math.floor(b.x / step),
        j0 = Math.ceil(a.y / step),
        j1 = Math.floor(b.y / step);
      if (i1 - i0 < 600)
        for (let i = i0; i <= i1; i++) {
          const x = Math.round(W / 2 + (i * step - cam.x) * cam.z) + 0.5;
          ctx.moveTo(x, 0);
          ctx.lineTo(x, H);
        }
      if (j1 - j0 < 600)
        for (let j = j0; j <= j1; j++) {
          const y = Math.round(H / 2 - (j * step - cam.y) * cam.z) + 0.5;
          ctx.moveTo(0, y);
          ctx.lineTo(W, y);
        }
      ctx.stroke();
    };
    lines(g.minor, C.gridMinor);
    lines(g.major, C.gridMajor);
    const o = w2s({ x: 0, y: 0 });
    ctx.beginPath();
    ctx.strokeStyle = C.axis;
    ctx.lineWidth = 1;
    if (o.x >= 0 && o.x <= W) {
      const x = Math.round(o.x) + 0.5;
      ctx.moveTo(x, 0);
      ctx.lineTo(x, H);
    }
    if (o.y >= 0 && o.y <= H) {
      const y = Math.round(o.y) + 0.5;
      ctx.moveTo(0, y);
      ctx.lineTo(W, y);
    }
    ctx.stroke();
  }
  function isMult(v: number, m: number) {
    const r = v / m;
    return Math.abs(r - Math.round(r)) < 1e-6;
  }
  function drawRulers() {
    const g = gridSteps(),
      a = s2w(0, H),
      b = s2w(W, 0);
    const lab = (v: number) => (doc.units === "mm" ? String(Math.round(v * MM)) : trimNum(v, 3));
    ctx.fillStyle = C.chrome;
    ctx.fillRect(0, 0, W, RULER);
    ctx.fillRect(0, 0, RULER, H);
    ctx.strokeStyle = C.line;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, RULER + 0.5);
    ctx.lineTo(W, RULER + 0.5);
    ctx.moveTo(RULER + 0.5, 0);
    ctx.lineTo(RULER + 0.5, H);
    ctx.stroke();
    ctx.fillStyle = C.muted;
    ctx.strokeStyle = C.muted;
    ctx.font = "500 10.5px " + C.fontBody;
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";
    ctx.beginPath();
    for (let i = Math.ceil(a.x / g.minor), i1 = Math.floor(b.x / g.minor); i <= i1; i++) {
      const wx = i * g.minor,
        x = Math.round(W / 2 + (wx - cam.x) * cam.z) + 0.5;
      if (x < RULER) continue;
      const major = isMult(wx, g.major);
      ctx.moveTo(x, RULER);
      ctx.lineTo(x, RULER - (major ? 9 : 3));
      if (major) ctx.fillText(lab(wx), x + 3, 7.5);
    }
    for (let j = Math.ceil(a.y / g.minor), j1 = Math.floor(b.y / g.minor); j <= j1; j++) {
      const wy = j * g.minor,
        y = Math.round(H / 2 - (wy - cam.y) * cam.z) + 0.5;
      if (y < RULER) continue;
      const major = isMult(wy, g.major);
      ctx.moveTo(RULER, y);
      ctx.lineTo(RULER - (major ? 9 : 3), y);
      if (major && y > RULER + 26) {
        ctx.save();
        ctx.translate(7.5, y - 3);
        ctx.rotate(-Math.PI / 2);
        ctx.fillText(lab(wy), 0, 0);
        ctx.restore();
      }
    }
    ctx.stroke();
    if (mouse.inside) {
      const q = curSnap ? w2s(curSnap) : { x: mouse.sx, y: mouse.sy };
      ctx.strokeStyle = C.accent;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      if (q.x > RULER) {
        ctx.moveTo(q.x, 0);
        ctx.lineTo(q.x, RULER);
      }
      if (q.y > RULER) {
        ctx.moveTo(0, q.y);
        ctx.lineTo(RULER, q.y);
      }
      ctx.stroke();
    }
    ctx.fillStyle = C.chrome;
    ctx.fillRect(0, 0, RULER, RULER);
    ctx.fillStyle = C.muted;
    ctx.textAlign = "center";
    ctx.font = "600 10.5px " + C.fontDisplay;
    ctx.fillText(doc.units, RULER / 2, RULER / 2 + 0.5);
  }

  function pathShape(s: Shape | NewShape) {
    ctx.beginPath();
    if (s.t === "rect" || s.t === "slice") {
      const c = rectCorners(s).map(w2s);
      ctx.moveTo(c[0].x, c[0].y);
      for (let i = 1; i < 4; i++) ctx.lineTo(c[i].x, c[i].y);
      ctx.closePath();
    } else if (s.t === "line") {
      const a = w2s({ x: s.x1, y: s.y1 }),
        b = w2s({ x: s.x2, y: s.y2 });
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
    } else if (s.t === "circle") {
      const c = w2s({ x: s.cx, y: s.cy });
      ctx.arc(c.x, c.y, Math.max(s.r * cam.z, 0.5), 0, Math.PI * 2);
    }
  }
  type SliceLook = Pick<SliceShape, "cx" | "cy" | "w" | "h" | "view" | "name" | "piece">;
  const sliceLabel = (s: SliceLook) => [VIEWS[s.view].label.toUpperCase(), (s.name || VIEWS[s.view].also) + (s.piece ? "  ·  " + s.piece : "")];
  /** Where a slice's name tab sits, in canvas pixels: on top of the frame, at its left end. */
  function sliceTab(s: SliceLook) {
    const a = w2s({ x: s.cx - s.w / 2, y: s.cy + s.h / 2 }),
      [name, also] = sliceLabel(s);
    ctx.font = "600 " + 13 * UI + "px " + C.fontDisplay;
    const w1 = ctx.measureText(name).width;
    ctx.font = "500 " + 11.5 * UI + "px " + C.fontBody;
    const w2 = ctx.measureText(also).width;
    // zoomed out, a tab never runs past its own frame: first the detail goes, then the tab
    const room = s.w * cam.z,
      full = w1 + w2 + 21 * UI,
      brief = w1 + 14 * UI;
    return { x: a.x, y: a.y - 20 * UI, w: full <= room ? full : brief <= room ? brief : 0, h: 20 * UI, w1, full: full <= room };
  }
  function drawSlice(s: SliceLook, color = C.muted) {
    const a = w2s({ x: s.cx - s.w / 2, y: s.cy + s.h / 2 }),
      t = sliceTab(s),
      [name, also] = sliceLabel(s);
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.2 * UI;
    ctx.setLineDash([7 * UI, 4 * UI]);
    ctx.strokeRect(a.x, a.y, s.w * cam.z, s.h * cam.z);
    ctx.setLineDash([]);
    if (!t.w) return;
    ctx.fillStyle = color;
    ctx.fillRect(t.x - 0.6 * UI, t.y, t.w, t.h);
    ctx.fillStyle = C.paper;
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.font = "600 " + 13 * UI + "px " + C.fontDisplay;
    ctx.fillText(name, t.x + 7 * UI, t.y + 10.5 * UI);
    if (!t.full) return;
    ctx.font = "500 " + 11.5 * UI + "px " + C.fontBody;
    ctx.fillText(also, t.x + 13 * UI + t.w1, t.y + 10.5 * UI);
  }
  function drawShape(s: Shape) {
    pathShape(s);
    if (s.t === "rect" && s.fill !== false) {
      ctx.fillStyle = C.wood;
      ctx.fill();
    }
    ctx.strokeStyle = C.ink;
    ctx.lineWidth = 1.4 * UI;
    ctx.lineJoin = "miter";
    ctx.lineCap = "round";
    ctx.stroke();
  }
  function drawDimGeom(g: G.DimGeom, label: string, color: string) {
    const A = w2s(g.A),
      B = w2s(g.B),
      P = w2s(g.P),
      Q = w2s(g.Q);
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = UI;
    ctx.lineCap = "butt";
    ctx.beginPath();
    const ext = (a: Pt, p: Pt) => {
      const d = Math.hypot(p.x - a.x, p.y - a.y);
      if (d < 2) return;
      const ux = (p.x - a.x) / d,
        uy = (p.y - a.y) / d;
      ctx.moveTo(a.x + ux * 3 * UI, a.y + uy * 3 * UI);
      ctx.lineTo(p.x + ux * 5 * UI, p.y + uy * 5 * UI);
    };
    ext(A, P);
    ext(B, Q);
    ctx.moveTo(P.x, P.y);
    ctx.lineTo(Q.x, Q.y);
    ctx.stroke();
    const ang = Math.atan2(Q.y - P.y, Q.x - P.x),
      ta = ang - Math.PI / 4,
      t = 4.5 * UI;
    ctx.lineWidth = 1.8 * UI;
    ctx.beginPath();
    for (const p of [P, Q]) {
      ctx.moveTo(p.x - Math.cos(ta) * t, p.y - Math.sin(ta) * t);
      ctx.lineTo(p.x + Math.cos(ta) * t, p.y + Math.sin(ta) * t);
    }
    ctx.stroke();
    let a = ang; // keep the text readable from the bottom or the right of the sheet
    if (a >= Math.PI / 2 - 1e-6) a -= Math.PI;
    else if (a < -Math.PI / 2 - 1e-6) a += Math.PI;
    ctx.save();
    ctx.translate((P.x + Q.x) / 2, (P.y + Q.y) / 2);
    ctx.rotate(a);
    ctx.font = "600 " + 13 * UI + "px " + C.fontDisplay;
    ctx.textAlign = "center";
    ctx.textBaseline = "alphabetic";
    ctx.lineWidth = 4 * UI;
    ctx.strokeStyle = C.paper;
    ctx.lineJoin = "round";
    ctx.strokeText(label, 0, -5 * UI);
    ctx.fillText(label, 0, -5 * UI);
    ctx.restore();
  }
  function drawText(s: Extract<Shape, { t: "text" }>, color?: string) {
    if (editing && editing.id === s.id) return;
    const p = w2s({ x: s.x, y: s.y }),
      px = s.size * cam.z;
    ctx.fillStyle = color || C.ink;
    if (px < 3) {
      ctx.fillRect(p.x, p.y - 1, textW(s) * cam.z, 1);
      return;
    }
    ctx.font = "500 " + px + "px " + C.fontBody;
    ctx.textAlign = "left";
    ctx.textBaseline = "alphabetic";
    ctx.fillText(s.text, p.x, p.y);
  }
  function drawSizeLabels() {
    ctx.font = "600 " + 11.5 * UI + "px " + C.fontDisplay;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillStyle = C.ink;
    for (const s of doc.shapes) {
      if (s.t !== "rect") continue;
      const long = Math.max(s.w, s.h),
        short = Math.min(s.w, s.h);
      if (short * cam.z < 13 * UI) continue;
      const size = bare(short) + " × " + bare(long);
      let txt = s.name ? s.name + "   " + size : size;
      if (ctx.measureText(txt).width > long * cam.z - 10) {
        txt = size;
        if (ctx.measureText(txt).width > long * cam.z - 10) continue;
      }
      const c = w2s({ x: s.cx, y: s.cy });
      let ang = -rad(s.rot || 0) + (s.h > s.w ? -Math.PI / 2 : 0);
      while (ang > Math.PI / 2 + 1e-9) ang -= Math.PI;
      while (ang < -Math.PI / 2 - 1e-9) ang += Math.PI;
      ctx.save();
      ctx.translate(c.x, c.y);
      ctx.rotate(ang);
      ctx.fillText(txt, 0, 0.5);
      ctx.restore();
    }
  }
  function drawScene() {
    for (const s of doc.shapes) if (s.t === "slice") drawSlice(s);
    for (const s of doc.shapes) if (s.t === "rect" || s.t === "line" || s.t === "circle") drawShape(s);
    if (prefs.sizes) drawSizeLabels();
    for (const s of doc.shapes)
      if (s.t === "dim") {
        const g = dimGeom(s);
        drawDimGeom(g, fmtLen(g.value), C.dim);
      }
    for (const s of doc.shapes) if (s.t === "text") drawText(s);
  }

  function pill(x: number, y: number, lines: string[], anchor?: "center") {
    ctx.font = "600 13px " + C.fontDisplay;
    const w1 = ctx.measureText(lines[0]).width;
    let w2 = 0;
    if (lines[1]) {
      ctx.font = "500 11.5px " + C.fontBody;
      w2 = ctx.measureText(lines[1]).width;
    }
    const w = Math.max(w1, w2) + 16,
      hh = lines[1] ? 38 : 23;
    if (anchor === "center") {
      x -= w / 2;
      y -= hh / 2;
    }
    x = clamp(x, RULER + 4, Math.max(RULER + 4, W - w - 4));
    y = clamp(y, RULER + 4, Math.max(RULER + 4, H - hh - 4));
    ctx.fillStyle = C.ink;
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(x, y, w, hh, 5);
    else ctx.rect(x, y, w, hh);
    ctx.fill();
    ctx.fillStyle = C.paper;
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.font = "600 13px " + C.fontDisplay;
    ctx.fillText(lines[0], x + 8, y + 12);
    if (lines[1]) {
      ctx.font = "500 11.5px " + C.fontBody;
      ctx.fillText(lines[1], x + 8, y + 27);
    }
  }
  function drawHandles(s: Shape) {
    for (const hd of handlesOf(s)) {
      const q = w2s(hd),
        hot = hoverHandle && hoverHandle.key === hd.key;
      if (hd.stem) {
        const st = w2s(hd.stem);
        ctx.strokeStyle = C.accent;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(st.x, st.y);
        ctx.lineTo(q.x, q.y);
        ctx.stroke();
      }
      ctx.fillStyle = hot ? C.accent : C.paper;
      ctx.strokeStyle = C.accent;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      if (hd.round) ctx.arc(q.x, q.y, 5, 0, Math.PI * 2);
      else ctx.rect(Math.round(q.x) - 4.5, Math.round(q.y) - 4.5, 9, 9);
      ctx.fill();
      ctx.stroke();
    }
  }
  function drawSelection() {
    if (hover && !sel.has(hover) && tool === "select" && !op) {
      const s = byId(hover);
      if (s) {
        ctx.globalAlpha = 0.55;
        outline(s, 1.5);
        ctx.globalAlpha = 1;
      }
    }
    for (const id of sel) {
      const s = byId(id);
      if (s) outline(s, 2);
    }
    if (sel.size === 1 && tool === "select") {
      const s = byId([...sel][0]);
      if (s && !(editing && editing.id === s.id)) drawHandles(s);
    }
  }
  function outline(s: Shape, lw: number, color?: string) {
    const col = color || C.accent;
    if (s.t === "dim") {
      const g = dimGeom(s);
      drawDimGeom(g, fmtLen(g.value), col);
      return;
    }
    if (s.t === "text") {
      const b = bbox(s),
        a = w2s({ x: b.x0, y: b.y1 }),
        c = w2s({ x: b.x1, y: b.y0 });
      ctx.strokeStyle = col;
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 3]);
      ctx.strokeRect(a.x - 3, a.y - 2, c.x - a.x + 6, c.y - a.y + 4);
      ctx.setLineDash([]);
      return;
    }
    if (s.t === "slice") drawSlice(s, col);
    pathShape(s);
    ctx.strokeStyle = col;
    ctx.lineWidth = lw;
    ctx.stroke();
  }
  /* shapes Claude just added or changed glow for a moment, so you can see what moved */
  function drawFlashes() {
    if (!flashes.size) return;
    const now = performance.now();
    for (const [id, until] of flashes) {
      const s = byId(id);
      if (!s || until <= now) {
        flashes.delete(id);
        continue;
      }
      const left = (until - now) / FLASH_MS;
      ctx.save();
      ctx.globalAlpha = Math.min(1, left * 1.6);
      if (s.t === "rect" || s.t === "circle" || s.t === "line") {
        pathShape(s);
        ctx.strokeStyle = C.claude;
        ctx.lineWidth = 7;
        ctx.globalAlpha *= 0.35;
        ctx.stroke();
        ctx.globalAlpha = Math.min(1, left * 1.6);
      }
      outline(s, 2.5, C.claude);
      ctx.restore();
    }
    if (flashes.size) requestDraw();
  }
  const SNAP_NAME: Record<string, string> = { end: "Corner", mid: "Midpoint", center: "Center", quad: "Quadrant", x: "Intersection", edge: "On edge", level: "Level with point" };
  function drawSnap() {
    const s = curSnap;
    if (!s) return;
    const q = w2s(s);
    ctx.strokeStyle = C.accent;
    ctx.fillStyle = C.accent;
    ctx.lineWidth = 1;
    if (s.guides && s.guides.length) {
      ctx.setLineDash([5, 4]);
      ctx.beginPath();
      for (const g of s.guides) {
        const a = w2s(g.a),
          b = w2s(g.b || s);
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
      }
      ctx.stroke();
      ctx.setLineDash([]);
    }
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    const r = 5.5;
    switch (s.kind) {
      case "end":
        ctx.rect(q.x - r, q.y - r, r * 2, r * 2);
        break;
      case "mid":
        ctx.moveTo(q.x, q.y - r - 1);
        ctx.lineTo(q.x + r + 1, q.y + r);
        ctx.lineTo(q.x - r - 1, q.y + r);
        ctx.closePath();
        break;
      case "center":
        ctx.arc(q.x, q.y, r, 0, Math.PI * 2);
        break;
      case "quad":
        ctx.moveTo(q.x, q.y - r - 1);
        ctx.lineTo(q.x + r + 1, q.y);
        ctx.lineTo(q.x, q.y + r + 1);
        ctx.lineTo(q.x - r - 1, q.y);
        ctx.closePath();
        break;
      case "x":
        ctx.moveTo(q.x - r, q.y - r);
        ctx.lineTo(q.x + r, q.y + r);
        ctx.moveTo(q.x + r, q.y - r);
        ctx.lineTo(q.x - r, q.y + r);
        break;
      case "edge":
        ctx.moveTo(q.x - r, q.y - r);
        ctx.lineTo(q.x + r, q.y - r);
        ctx.lineTo(q.x - r, q.y + r);
        ctx.lineTo(q.x + r, q.y + r);
        ctx.closePath();
        break;
      default:
        ctx.arc(q.x, q.y, 2.2, 0, Math.PI * 2);
        ctx.fill();
        ctx.beginPath();
    }
    ctx.stroke();
    const name = SNAP_NAME[s.kind];
    if (name) {
      ctx.font = "600 11.5px " + C.fontDisplay;
      ctx.textAlign = "left";
      ctx.textBaseline = "alphabetic";
      ctx.lineWidth = 3.5;
      ctx.strokeStyle = C.paper;
      ctx.lineJoin = "round";
      ctx.strokeText(name, q.x + 10, q.y - 9);
      ctx.fillText(name, q.x + 10, q.y - 9);
    }
  }
  function strokeEdge(e: EdgeSrc, lw: number, alpha: number) {
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.strokeStyle = C.accent;
    ctx.lineWidth = lw;
    ctx.lineCap = "round";
    ctx.setLineDash([]);
    ctx.beginPath();
    if (e.kind === "circle") {
      const c = w2s({ x: e.cx, y: e.cy });
      ctx.arc(c.x, c.y, Math.max(e.r * cam.z, 0.5), 0, Math.PI * 2);
    } else {
      const a = w2s(e.a),
        b = w2s(e.b);
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
    }
    ctx.stroke();
    ctx.restore();
  }
  const TYPED_LABEL: Record<string, string> = { line: "Length", board: "Length", rect: "Width, height", circle: "Radius", offset: "Distance", slice: "Width, height" };
  /* the shape being drawn, plus the readout that follows the cursor */
  function drawOp() {
    let hud: string | string[] | null = null;
    if (tool === "offset" && hoverEdge && !(op && op.stage === "drag")) strokeEdge(hoverEdge, 4, 0.4);
    if (op) {
      const p = curSnap || { x: mouse.wx, y: mouse.wy };
      ctx.strokeStyle = C.accent;
      ctx.lineWidth = 1.6;
      ctx.lineCap = "round";
      switch (op.type) {
        case "line": {
          const a = w2s(op.p0),
            b = w2s(p);
          ctx.beginPath();
          ctx.moveTo(a.x, a.y);
          ctx.lineTo(b.x, b.y);
          ctx.stroke();
          hud = fmtLen(dist(op.p0, p)) + "   " + fmtAng(normAng(deg(Math.atan2(p.y - op.p0.y, p.x - op.p0.x))));
          break;
        }
        case "rect": {
          const a = w2s(op.p0),
            b = w2s(p);
          ctx.fillStyle = C.wood;
          ctx.fillRect(a.x, a.y, b.x - a.x, b.y - a.y);
          ctx.strokeRect(a.x, a.y, b.x - a.x, b.y - a.y);
          hud = fmtLen(Math.abs(p.x - op.p0.x)) + " × " + fmtLen(Math.abs(p.y - op.p0.y));
          break;
        }
        case "slice": {
          const w = Math.abs(p.x - op.p0.x),
            h = Math.abs(p.y - op.p0.y);
          drawSlice({ cx: (op.p0.x + p.x) / 2, cy: (op.p0.y + p.y) / 2, w, h, view: sliceView, piece: slicePiece }, C.accent);
          hud = fmtLen(w) + " × " + fmtLen(h);
          break;
        }
        case "circle": {
          const c = w2s(op.p0),
            r = dist(op.p0, p);
          ctx.beginPath();
          ctx.arc(c.x, c.y, r * cam.z, 0, Math.PI * 2);
          ctx.stroke();
          ctx.setLineDash([4, 3]);
          ctx.beginPath();
          ctx.moveTo(c.x, c.y);
          const e = w2s(p);
          ctx.lineTo(e.x, e.y);
          ctx.stroke();
          ctx.setLineDash([]);
          hud = "R " + fmtLen(r) + "   ⌀ " + fmtLen(r * 2);
          break;
        }
        case "board": {
          const L = dist(op.p0, p);
          if (L > EPS) {
            const b = makeBoard(op.p0, p, prefs.boardW, prefs.boardSide);
            pathShape(b);
            ctx.fillStyle = C.wood;
            ctx.fill();
            ctx.stroke();
            const a = w2s(op.p0),
              e = w2s(p);
            ctx.setLineDash([4, 3]);
            ctx.beginPath();
            ctx.moveTo(a.x, a.y);
            ctx.lineTo(e.x, e.y);
            ctx.stroke();
            ctx.setLineDash([]);
          }
          hud = fmtLen(L) + " × " + fmtLen(prefs.boardW) + "   " + fmtAng(normAng(deg(Math.atan2(p.y - op.p0.y, p.x - op.p0.x))));
          break;
        }
        case "dim": {
          if (op.stage === 1) {
            const a = w2s(resolvePt(op.a)),
              b = w2s(p);
            ctx.setLineDash([4, 3]);
            ctx.beginPath();
            ctx.moveTo(a.x, a.y);
            ctx.lineTo(b.x, b.y);
            ctx.stroke();
            ctx.setLineDash([]);
            hud = fmtLen(dist(resolvePt(op.a), p));
          } else {
            const A = resolvePt(op.a),
              B = resolvePt(op.b);
            const g = dimGeom(Object.assign({ a: op.a, b: op.b }, dimFromCursor(A, B, p)));
            drawDimGeom(g, fmtLen(g.value), C.accent);
          }
          break;
        }
        case "measure": {
          const q = op.stage === 2 ? op.p1 : p,
            a = w2s(op.p0),
            b = w2s(q);
          ctx.strokeStyle = C.dim;
          ctx.fillStyle = C.dim;
          ctx.lineWidth = 1.5;
          ctx.setLineDash([6, 4]);
          ctx.beginPath();
          ctx.moveTo(a.x, a.y);
          ctx.lineTo(b.x, b.y);
          ctx.stroke();
          ctx.setLineDash([]);
          for (const e of [a, b]) {
            ctx.beginPath();
            ctx.arc(e.x, e.y, 3, 0, Math.PI * 2);
            ctx.fill();
          }
          const dx = Math.abs(q.x - op.p0.x),
            dy = Math.abs(q.y - op.p0.y);
          const lines = [
            fmtLen(dist(op.p0, q)),
            "across " + fmtLen(dx) + "   up " + fmtLen(dy) + "   " + fmtAng(normAng(deg(Math.atan2(q.y - op.p0.y, q.x - op.p0.x)))),
          ];
          if (op.stage === 2) pill((a.x + b.x) / 2, Math.min(a.y, b.y) - 32, lines, "center");
          else pill(mouse.sx + 16, mouse.sy + 18, lines);
          break;
        }
        case "offset": {
          const src = op.src,
            last = prefs.offsetDist > 0 ? prefs.offsetDist : 0;
          strokeEdge(src, 3, 1);
          const ghost = (d: number) => {
            // dashed: where the remembered distance would land
            const g = offsetShape(src, d);
            if (!g) return null;
            ctx.save();
            ctx.setLineDash([6, 4]);
            ctx.globalAlpha = 0.8;
            ctx.lineWidth = 1.4;
            pathShape(g);
            ctx.stroke();
            ctx.restore();
            return g;
          };
          if (op.stage === "drag") {
            if (last && !op.same) ghost(op.side * last);
            if (last && op.touch) ghost(-op.side * last);
            const g = Math.abs(op.d) > EPS ? offsetShape(src, op.d) : null;
            if (g) {
              pathShape(g);
              ctx.lineWidth = 1.8;
              ctx.stroke();
              hud = [fmtLen(Math.abs(op.d)) + (op.same ? "   same as last" : "")];
            }
            if (last && !op.same) hud = ((hud as string[]) || []).concat("Enter reuses " + fmtLen(last));
          } else {
            const g = ghost(op.d);
            if (g && !typed) {
              const label = ["Enter adds another at " + fmtLen(Math.abs(op.d))];
              if (g.t === "circle") {
                const q = w2s({ x: g.cx, y: g.cy + g.r });
                pill(q.x, q.y - 22, label, "center");
              } else if (g.t === "line") {
                const m = w2s({ x: (g.x1 + g.x2) / 2, y: (g.y1 + g.y2) / 2 }),
                  s0 = w2s({ x: (src.a.x + src.b.x) / 2, y: (src.a.y + src.b.y) / 2 });
                const dl = Math.hypot(m.x - s0.x, m.y - s0.y) || 1;
                pill(m.x + ((m.x - s0.x) / dl) * 26, m.y + ((m.y - s0.y) / dl) * 26, label, "center");
              }
            }
          }
          break;
        }
        case "move":
          if (op.started && op.delta) hud = "Δx " + fmtLen(op.delta.x) + "   Δy " + fmtLen(op.delta.y);
          break;
        case "handle":
          if (op.started) hud = op.hud || null;
          break;
        case "marquee": {
          const x = Math.min(op.a.sx, op.b.sx),
            y = Math.min(op.a.sy, op.b.sy),
            w = Math.abs(op.b.sx - op.a.sx),
            hh = Math.abs(op.b.sy - op.a.sy);
          ctx.lineWidth = 1;
          ctx.fillStyle = hexA(C.accent, 0.08);
          ctx.fillRect(x, y, w, hh);
          if (op.b.sx < op.a.sx) ctx.setLineDash([5, 4]);
          ctx.strokeRect(x + 0.5, y + 0.5, w, hh);
          ctx.setLineDash([]);
          break;
        }
      }
      if (typed && TYPED_LABEL[op.type]) hud = TYPED_LABEL[op.type] + "  " + typed + "▏";
    }
    if (hud && mouse.inside) pill(mouse.sx + 16, mouse.sy + 18, Array.isArray(hud) ? hud : [hud]);
  }

  function draw() {
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.setLineDash([]);
    ctx.globalAlpha = 1;
    ctx.fillStyle = C.paper;
    ctx.fillRect(0, 0, W, H);
    drawGrid();
    drawScene();
    drawSelection();
    drawFlashes();
    drawOp();
    if (tool !== "select" || (op && op.started)) drawSnap();
    drawRulers();
  }

  /* ================= document edits ================= */
  const snapshot = () => JSON.stringify(doc.shapes);
  function pushUndo() {
    hist.past.push(snapshot());
    if (hist.past.length > 200) hist.past.shift();
    hist.future.length = 0;
  }
  function restore(json: string) {
    doc.shapes = JSON.parse(json);
  }
  function undo() {
    if (op) {
      const idle = (op.type === "measure" && op.stage === 2) || (op.type === "offset" && op.stage === "armed");
      cancelOp();
      if (!idle) return;
    }
    if (!hist.past.length) return;
    hist.future.push(snapshot());
    restore(hist.past.pop()!);
    afterChange();
  }
  function redo() {
    if (op && op.type === "measure") cancelOp();
    if (op || !hist.future.length) return;
    hist.past.push(snapshot());
    restore(hist.future.pop()!);
    afterChange();
  }
  function freshId(used: Set<string>) {
    let id;
    do {
      id = uid();
    } while (used.has(id));
    used.add(id);
    return id;
  }
  function addShape<T extends NewShape>(s: T): T & { id: string } {
    const made = s as T & { id: string };
    made.id = freshId(new Set(doc.shapes.map((x) => x.id)));
    doc.shapes.push(made as unknown as Shape);
    return made;
  }
  /** The pieces the slices belong to, in order; "" is the one without a name. */
  const pieces = () => [...new Set(doc.shapes.flatMap((s) => (s.t === "slice" ? [pieceOf(s)] : [])))];
  function cloneShapes(list: Shape[], dx: number, dy: number): Shape[] {
    const used = new Set(doc.shapes.map((s) => s.id)),
      map = new Map<string, string>();
    const views = doc.shapes.slice();
    // one slice copied is the start of another view; several are another build, with the same views
    const whole = list.filter((s) => s.t === "slice").length > 1,
      taken = new Set(pieces()),
      copyOf = new Map<string, string>();
    const another = (piece = "") => {
      if (!copyOf.has(piece)) {
        let n = 2;
        while (taken.has(`${piece || "Piece"} ${n}`)) n++;
        copyOf.set(piece, `${piece || "Piece"} ${n}`);
        taken.add(copyOf.get(piece)!);
      }
      return copyOf.get(piece)!;
    };
    const out = list.map((s) => {
      const c = clone(s);
      c.id = freshId(used);
      if (c.t === "slice") {
        if (whole) c.piece = another(c.piece);
        else c.view = freeView(views, c.piece, c.view);
        views.push(c);
      }
      map.set(s.id, c.id);
      return c;
    });
    for (const c of out) {
      if (c.t === "dim") {
        for (const k of ["a", "b"] as const) {
          const pt = c[k];
          if (pt.ref) {
            if (map.has(pt.ref.id)) pt.ref.id = map.get(pt.ref.id)!;
            else delete pt.ref;
          }
          pt.x += dx;
          pt.y += dy;
        }
      } else translate(c, dx, dy);
    }
    return out;
  }
  function pruneSel() {
    for (const id of [...sel]) if (!byId(id)) sel.delete(id);
    if (hover && !byId(hover)) hover = null;
  }
  function afterChange() {
    syncDims();
    pruneSel();
    markChanged();
    renderInspector();
    renderParts();
    updateButtons();
    updateExample();
    updateHint();
    requestDraw();
  }
  function selectionChanged() {
    renderInspector();
    requestDraw();
  }
  function removeIds(ids: Set<string>) {
    doc.shapes = doc.shapes.filter((s) => {
      if (ids.has(s.id)) return false;
      if (s.t !== "dim") return true; // a dimension goes with the part it measured
      return !(s.a.ref && ids.has(s.a.ref.id) && s.b.ref && ids.has(s.b.ref.id));
    });
  }
  function deleteSel() {
    if (!sel.size) return;
    pushUndo();
    removeIds(new Set(sel));
    sel = new Set();
    afterChange();
  }
  /** Where a copy goes: a step away, or for a whole build clear of the sheet, so its views don't land in the others' slices. */
  function besides(list: Shape[], off: number): [number, number] {
    const b = docBounds(list),
      all = docBounds(doc.shapes);
    if (!b || !all || list.filter((s) => s.t === "slice").length < 2) return [off, -off];
    return [Math.max(all.x1, b.x1) - b.x0 + (b.x1 - b.x0) * 0.15, 0];
  }
  function duplicateSel() {
    const list = withContents(selList());
    if (!list.length) return;
    pushUndo();
    const off = gridSteps().minor * 4,
      copies = cloneShapes(list, ...besides(list, off));
    doc.shapes.push(...copies);
    sel = new Set(copies.map((c) => c.id));
    afterChange();
  }
  let clipboard: Shape[] | null = null,
    pasteN = 0;
  function copySel() {
    const list = withContents(selList());
    if (list.length) {
      clipboard = clone(list);
      pasteN = 0;
    }
  }
  function paste() {
    if (!clipboard) return;
    pushUndo();
    const off = gridSteps().minor * 4 * ++pasteN,
      copies = cloneShapes(clipboard, ...besides(clipboard, off));
    doc.shapes.push(...copies);
    sel = new Set(copies.map((c) => c.id));
    setTool("select");
    afterChange();
  }
  function nudge(dx: number, dy: number) {
    const list = withContents(selList());
    if (!list.length) return;
    pushUndo();
    for (const s of list) translate(s, dx, dy);
    afterChange();
  }

  /* ================= tools ================= */
  function setTool(t: Tool) {
    if (tool === t) return;
    closeText(true);
    if (op) cancelOp();
    tool = t;
    curSnap = null;
    hover = null;
    hoverHandle = null;
    hoverEdge = null;
    if (t === "offset") renderOffsetOpts();
    if (t === "slice") {
      // carry on with the piece in hand: the selected slice's, or the last one drawn
      const last = selList().findLast((s) => s.t === "slice") || doc.shapes.findLast((s) => s.t === "slice");
      slicePiece = (last?.t === "slice" && last.piece) || "";
      sliceView = freeView(doc.shapes, slicePiece);
    }
    updateHint();
    updateCursor();
    requestDraw();
  }
  function cancelOp() {
    if (op && op.undo) {
      const snap = hist.past.pop();
      if (snap) restore(snap);
      pruneSel();
    }
    op = null;
    typed = "";
    curSnap = null;
    renderInspector();
    updateHint();
    updateCursor();
    requestDraw();
  }
  const toPt = (sn: Snap) => (sn.ref ? { x: sn.x, y: sn.y, ref: { id: sn.ref.id, key: sn.ref.key } } : { x: sn.x, y: sn.y });

  function opSnap(e: PointerEvent, sx: number, sy: number): Snap {
    const raw = s2w(sx, sy),
      o: SnapOpts = { free: e.ctrlKey || e.metaKey };
    if (op && (op.type === "line" || op.type === "board")) {
      o.from = op.p0;
      o.constrain = e.shiftKey;
      if (op.chain0) o.extra = [{ x: op.chain0.x, y: op.chain0.y, kind: "end", key: "chain" }];
    } else if (op && op.type === "circle") o.from = op.p0;
    else if (op && op.type === "measure" && op.stage === 1) {
      o.from = op.p0;
      o.constrain = e.shiftKey;
    } else if (op && op.type === "dim" && op.stage === 2) o.gridOnly = true;
    let sn = snapPoint(raw, o);
    if (op && op.type === "rect" && e.shiftKey) {
      const dx = sn.x - op.p0.x,
        dy = sn.y - op.p0.y,
        m = Math.max(Math.abs(dx), Math.abs(dy));
      sn = { x: op.p0.x + m * (dx < 0 ? -1 : 1), y: op.p0.y + m * (dy < 0 ? -1 : 1), kind: "lock", guides: [] };
    }
    return sn;
  }
  function toolDown(e: PointerEvent, sx: number, sy: number) {
    if (tool === "select") return selectDown(e, sx, sy);
    if (tool === "text") return; // placed on release, so the text box can take focus
    if (tool === "offset") return offsetDown(e, sx, sy);
    const sn = opSnap(e, sx, sy);
    curSnap = sn;
    const press = { pid: e.pointerId, down: { sx, sy } };
    if (tool === "measure") {
      if (!op || op.type !== "measure" || op.stage === 2) op = Object.assign({ type: "measure", p0: { x: sn.x, y: sn.y }, stage: 1 }, press);
      else {
        op.p1 = { x: sn.x, y: sn.y };
        op.stage = 2;
      }
      return;
    }
    if (op) {
      commitOp(sn, Object.assign({ click: true }, press));
      return;
    }
    typed = "";
    if (tool === "dim") {
      if (sn.kind === "edge" && sn.seg) {
        // clicking an edge dimensions that edge
        const g = sn.seg.sg;
        op = {
          type: "dim",
          stage: 2,
          a: { x: g.a.x, y: g.a.y, ref: { id: sn.seg.id, key: g.ka } },
          b: { x: g.b.x, y: g.b.y, ref: { id: sn.seg.id, key: g.kb } },
        };
      } else op = Object.assign({ type: "dim", stage: 1, a: toPt(sn) }, press);
    } else op = Object.assign({ type: tool, p0: { x: sn.x, y: sn.y } }, press);
    updateHint();
  }
  function commitOp(sn: Pt, how: { click?: boolean; drag?: boolean; pid?: number; down?: any }) {
    const o = op;
    if (!o) return;
    const pt = { x: sn.x, y: sn.y };
    let made: Shape | null = null;
    switch (o.type) {
      case "line": {
        if (dist(o.p0, pt) < EPS) {
          if (how.click) cancelOp();
          return;
        } // clicking the same spot twice ends the chain
        pushUndo();
        made = addShape({ t: "line", x1: o.p0.x, y1: o.p0.y, x2: pt.x, y2: pt.y });
        const closed = o.chain0 && dist(pt, o.chain0) < EPS;
        op = how.click && !closed ? { type: "line", p0: pt, chain0: o.chain0 || o.p0, pid: how.pid, down: how.down } : null;
        break;
      }
      case "rect": {
        const w = Math.abs(pt.x - o.p0.x),
          hgt = Math.abs(pt.y - o.p0.y);
        if (w < EPS || hgt < EPS) {
          if (how.drag) cancelOp();
          return;
        }
        pushUndo();
        made = addShape({ t: "rect", cx: (o.p0.x + pt.x) / 2, cy: (o.p0.y + pt.y) / 2, w, h: hgt, rot: 0, fill: true });
        op = null;
        break;
      }
      case "slice": {
        const w = Math.abs(pt.x - o.p0.x),
          hgt = Math.abs(pt.y - o.p0.y);
        if (w < EPS || hgt < EPS) {
          if (how.drag) cancelOp();
          return;
        }
        pushUndo();
        made = addShape({ t: "slice", cx: (o.p0.x + pt.x) / 2, cy: (o.p0.y + pt.y) / 2, w, h: hgt, view: sliceView, ...(slicePiece ? { piece: slicePiece } : {}) });
        sliceView = freeView(doc.shapes, slicePiece);
        op = null;
        break;
      }
      case "circle": {
        const r = dist(o.p0, pt);
        if (r < EPS) {
          if (how.drag) cancelOp();
          return;
        }
        pushUndo();
        made = addShape({ t: "circle", cx: o.p0.x, cy: o.p0.y, r });
        op = null;
        break;
      }
      case "board": {
        if (dist(o.p0, pt) < EPS) {
          if (how.drag) cancelOp();
          return;
        }
        pushUndo();
        made = addShape(makeBoard(o.p0, pt, prefs.boardW, prefs.boardSide));
        op = null;
        break;
      }
      case "dim": {
        if (o.stage === 1) {
          if (dist(resolvePt(o.a), pt) < EPS) {
            if (how.drag) cancelOp();
            return;
          }
          o.b = toPt(sn as Snap);
          o.stage = 2;
          o.pid = null;
          o.down = null;
          updateHint();
          requestDraw();
          return;
        }
        pushUndo();
        made = addShape(Object.assign({ t: "dim" as const, a: o.a, b: o.b }, dimFromCursor(resolvePt(o.a), resolvePt(o.b), pt)));
        op = null;
        break;
      }
      default:
        return;
    }
    typed = "";
    if (!op) curSnap = null;
    if (made) sel = new Set([made.id]);
    afterChange();
  }
  /* ----- offset tool: click an edge, move to a side, then click, type a distance, or press Enter to reuse the last one ----- */
  function offsetAt(e: PointerEvent, sx: number, sy: number) {
    const raw = s2w(sx, sy),
      src = op.src,
      rawD = offsetSigned(src, raw);
    op.side = rawD < 0 ? -1 : 1;
    op.same = false;
    if (e.ctrlKey || e.metaKey) return { d: rawD, sn: null };
    const last = prefs.offsetDist > 0 ? prefs.offsetDist : 0;
    if (last && Math.abs(Math.abs(rawD) - last) < (op.touch ? 14 : 7) / cam.z) {
      op.same = true;
      return { d: op.side * last, sn: null };
    }
    const sn = snapPoint(raw, { pointOnly: true }); // through a corner, midpoint or center of another part
    if (sn.kind) {
      const d = offsetSigned(src, sn);
      if (Math.abs(d) > EPS) return { d, sn };
    }
    const st = snapStep();
    return { d: st ? op.side * Math.round(Math.abs(rawD) / st) * st : rawD, sn: null };
  }
  function offsetMove(e: PointerEvent, sx: number, sy: number) {
    if (!op || op.type !== "offset" || op.stage !== "drag") {
      hoverEdge = pickEdge(s2w(sx, sy), 8);
      curSnap = null;
      return;
    }
    const r = offsetAt(e, sx, sy);
    op.d = r.d;
    curSnap = r.sn;
  }
  function offsetDown(e: PointerEvent, sx: number, sy: number) {
    const raw = s2w(sx, sy),
      touch = e.pointerType === "touch";
    if (op && op.type === "offset" && op.stage === "drag") {
      op.touch = touch;
      const r = offsetAt(e, sx, sy);
      if (Math.abs(r.d) > EPS) commitOffset(r.d);
      return;
    }
    if (op && op.type === "offset" && op.stage === "armed") {
      // a click on the dashed line adds it
      const g = offsetShape(op.src, op.d);
      if (g && hitShape(g, raw, (touch ? 14 : 8) / cam.z)) {
        commitOffset(op.d);
        return;
      }
    }
    const ed = pickEdge(raw, touch ? 16 : 8);
    if (ed) {
      op = { type: "offset", stage: "drag", src: ed, d: 0, side: 1, same: false, touch, pid: e.pointerId, down: { sx, sy } };
      typed = "";
      hoverEdge = null;
      curSnap = null;
    } else if (op && op.type === "offset") {
      op = null;
      typed = "";
    }
  }
  /* adds the copy, remembers the distance, and arms the next one from the new line on the same side */
  function commitOffset(d: number) {
    if (!op || op.type !== "offset" || !(Math.abs(d) > EPS)) return false;
    const g = offsetShape(op.src, d);
    if (!g) return false;
    pushUndo();
    const made = addShape(g);
    prefs.offsetDist = Math.abs(d);
    savePrefs();
    const src: EdgeSrc =
      made.t === "circle"
        ? { kind: "circle", cx: made.cx, cy: made.cy, r: made.r, id: made.id }
        : made.t === "line"
          ? { kind: "seg", a: { x: made.x1, y: made.y1 }, b: { x: made.x2, y: made.y2 }, id: made.id }
          : op.src;
    op = { type: "offset", stage: "armed", src, d };
    typed = "";
    curSnap = null;
    hoverEdge = null;
    sel = new Set([made.id]);
    renderOffsetOpts();
    afterChange();
    return true;
  }

  /* a number typed while drawing sets the exact size */
  function commitTyped() {
    if (!op || !typed) return;
    const p = curSnap || { x: mouse.wx, y: mouse.wy },
      p0 = op.p0;
    const fail = () => {
      toast("“" + typed + "” is not a size I can read. Try 36, 3 1/2, 3' 2\" or 900mm.");
      typed = "";
      requestDraw();
    };
    if (op.type === "offset") {
      const v = parseLen(typed, doc.units);
      if (!(v > 0)) return fail();
      const side = op.stage === "armed" ? (op.d < 0 ? -1 : 1) : op.side;
      if (!commitOffset(side * v)) {
        toast("There is no room for a circle that much smaller.");
        typed = "";
        requestDraw();
      }
      return;
    }
    if (op.type === "line" || op.type === "board") {
      const parts = typed.split("<"),
        len = parseLen(parts[0], doc.units);
      if (!(len > 0)) return fail();
      let ang;
      if (parts.length > 1) {
        const a = parseFloat(parts[1]);
        if (!Number.isFinite(a)) return fail();
        ang = rad(a);
      } else ang = dist(p0, p) < EPS ? 0 : Math.atan2(p.y - p0.y, p.x - p0.x);
      const z0 = (v: number) => (Math.abs(v) < 1e-12 ? 0 : v);
      commitOp({ x: p0.x + z0(Math.cos(ang)) * len, y: p0.y + z0(Math.sin(ang)) * len }, { click: true });
    } else if (op.type === "rect" || op.type === "slice") {
      const parts = typed
        .split(/[,x×]/)
        .map((t) => t.trim())
        .filter(Boolean);
      const w = parseLen(parts[0], doc.units);
      let hgt = parts.length > 1 ? parseLen(parts[1], doc.units) : Math.abs(p.y - p0.y);
      if (parts.length === 1 && !(hgt > EPS)) hgt = w;
      if (!(w > 0) || !(hgt > 0)) return fail();
      commitOp({ x: p0.x + (p.x < p0.x ? -w : w), y: p0.y + (p.y < p0.y ? -hgt : hgt) }, { click: true });
    } else if (op.type === "circle") {
      const r = parseLen(typed, doc.units);
      if (!(r > 0)) return fail();
      commitOp({ x: p0.x + r, y: p0.y }, { click: true });
    }
  }

  /* ----- select tool ----- */
  function selectDown(e: PointerEvent, sx: number, sy: number) {
    const p = s2w(sx, sy),
      press = { pid: e.pointerId, down: { sx, sy }, started: false };
    const hd = hitHandle(sx, sy, e.pointerType === "touch" ? 16 : 8);
    if (hd) {
      op = Object.assign({ type: "handle", id: hd.id, key: hd.key, orig: clone(byId(hd.id)) }, press);
      return;
    }
    const s = pick(p);
    if (!s) {
      if (!e.shiftKey && sel.size) {
        sel = new Set();
        selectionChanged();
      }
      op = { type: "marquee", a: { sx, sy }, b: { sx, sy }, base: new Set(sel), pid: e.pointerId };
      return;
    }
    if (e.shiftKey) {
      if (sel.has(s.id)) sel.delete(s.id);
      else sel.add(s.id);
      selectionChanged();
      return;
    }
    const was = sel.has(s.id);
    if (!was) {
      sel = new Set([s.id]);
      selectionChanged();
    }
    if (s.t === "dim" && sel.size === 1) op = Object.assign({ type: "handle", id: s.id, key: "off", orig: clone(s) }, press);
    else op = Object.assign({ type: "move", p0: p, dup: e.altKey, hitId: s.id, was }, press);
  }
  function selectMove(e: PointerEvent, sx: number, sy: number) {
    if (op.type === "marquee") {
      op.b = { sx, sy };
      return;
    }
    if (!op.started) {
      if (Math.hypot(sx - op.down.sx, sy - op.down.sy) < 4) return;
      op.started = true;
      pushUndo();
      op.undo = true;
      if (op.type === "move") beginMove();
    }
    if (op.type === "move") doMove(e, sx, sy);
    else doHandle(e, sx, sy);
    renderInspector();
  }
  function beginMove() {
    if (op.dup) {
      const copies = cloneShapes(withContents(selList()), 0, 0);
      doc.shapes.push(...copies);
      sel = new Set(copies.map((c) => c.id));
    }
    op.orig = new Map();
    op.refs = [];
    let grab: Pt | null = null,
      gd = 14 / cam.z;
    const moving = withContents(selList());
    op.moving = new Set(moving.map((s) => s.id));
    for (const s of moving) {
      op.orig.set(s.id, clone(s));
      if (s.t === "dim" || s.t === "text") continue;
      for (const a of anchors(s)) {
        if (op.refs.length < 48) op.refs.push({ x: a.x, y: a.y });
        const d = Math.hypot(a.x - op.p0.x, a.y - op.p0.y);
        if (d < gd) {
          gd = d;
          grab = { x: a.x, y: a.y };
        }
      }
    }
    const b = docBounds([...op.orig.values()]); // the part keeps its place on the grid unless a corner was grabbed
    op.ref = grab || (b ? { x: b.x0, y: b.y0 } : { x: op.p0.x, y: op.p0.y });
  }
  function doMove(e: PointerEvent, sx: number, sy: number) {
    const raw = s2w(sx, sy),
      dx0 = raw.x - op.p0.x,
      dy0 = raw.y - op.p0.y,
      free = e.ctrlKey || e.metaKey;
    let best: { d: number; sn: Snap; r: Pt } | null = null;
    if (!free && !e.shiftKey && prefs.objSnap) {
      // any corner, midpoint or center of the moving parts may land on another part
      for (const r of op.refs as Pt[]) {
        const t = { x: r.x + dx0, y: r.y + dy0 },
          sn = snapPoint(t, { exclude: op.moving, pointOnly: true });
        if (!sn.kind) continue;
        const d = Math.hypot(sn.x - t.x, sn.y - t.y);
        if (!best || d < best.d) best = { d, sn, r };
      }
    }
    let d;
    if (best) {
      d = { x: best.sn.x - best.r.x, y: best.sn.y - best.r.y };
      curSnap = best.sn;
    } else {
      const sn = snapPoint({ x: op.ref.x + dx0, y: op.ref.y + dy0 }, { exclude: op.moving, from: op.ref, constrain: e.shiftKey, free });
      d = { x: sn.x - op.ref.x, y: sn.y - op.ref.y };
      curSnap = sn;
    }
    for (const [id, o] of op.orig as Map<string, Shape>) {
      const i = doc.shapes.findIndex((s) => s.id === id);
      if (i < 0) continue;
      const c = clone(o);
      doc.shapes[i] = c;
      translate(c, d.x, d.y);
    }
    syncDims();
    op.delta = d;
  }
  function resizeRect(s: RectShape, o: RectShape, key: string, p: Pt) {
    const t = rad(o.rot || 0),
      ux = { x: Math.cos(t), y: Math.sin(t) },
      uy = { x: -Math.sin(t), y: Math.cos(t) };
    const oc = rectCorners(o),
      i = +key[1],
      MIN = 1 / 64;
    const keep = (v: number) => (Math.abs(v) < MIN ? (v < 0 ? -MIN : MIN) : v);
    if (key[0] === "c") {
      const fix = oc[(i + 2) % 4],
        dx = p.x - fix.x,
        dy = p.y - fix.y;
      const lx = keep(dx * ux.x + dy * ux.y),
        ly = keep(dx * uy.x + dy * uy.y);
      s.w = Math.abs(lx);
      s.h = Math.abs(ly);
      s.cx = fix.x + (lx / 2) * ux.x + (ly / 2) * uy.x;
      s.cy = fix.y + (lx / 2) * ux.y + (ly / 2) * uy.y;
    } else {
      const a = oc[(i + 2) % 4],
        b = oc[(i + 3) % 4],
        fix = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
        dx = p.x - fix.x,
        dy = p.y - fix.y;
      if (i % 2 === 0) {
        const ly = keep(dx * uy.x + dy * uy.y);
        s.h = Math.abs(ly);
        s.w = o.w;
        s.cx = fix.x + (ly / 2) * uy.x;
        s.cy = fix.y + (ly / 2) * uy.y;
      } else {
        const lx = keep(dx * ux.x + dy * ux.y);
        s.w = Math.abs(lx);
        s.h = o.h;
        s.cx = fix.x + (lx / 2) * ux.x;
        s.cy = fix.y + (lx / 2) * ux.y;
      }
    }
  }
  function doHandle(e: PointerEvent, sx: number, sy: number) {
    const s = byId(op.id),
      o = op.orig,
      raw = s2w(sx, sy),
      free = e.ctrlKey || e.metaKey,
      self = new Set([op.id as string]);
    if (!s) return;
    curSnap = null;
    if (s.t === "line") {
      const other = op.key === "p0" ? { x: o.x2, y: o.y2 } : { x: o.x1, y: o.y1 };
      const sn = snapPoint(raw, { exclude: self, from: other, constrain: e.shiftKey, free });
      if (op.key === "p0") {
        s.x1 = sn.x;
        s.y1 = sn.y;
      } else {
        s.x2 = sn.x;
        s.y2 = sn.y;
      }
      curSnap = sn;
      op.hud = fmtLen(Math.hypot(s.x2 - s.x1, s.y2 - s.y1)) + "   " + fmtAng(normAng(deg(Math.atan2(sn.y - other.y, sn.x - other.x))));
    } else if (s.t === "rect" || s.t === "slice") {
      if (s.t === "rect" && op.key === "rot") {
        const a = deg(Math.atan2(raw.y - o.cy, raw.x - o.cx)) - 90;
        s.rot = normAng(e.shiftKey ? Math.round(a / 15) * 15 : Math.round(a));
        op.hud = fmtAng(s.rot);
      } else {
        const sn = snapPoint(raw, { exclude: self, free });
        resizeRect(s as RectShape, o, op.key, sn);
        curSnap = sn;
        op.hud = fmtLen(s.w) + " × " + fmtLen(s.h);
      }
    } else if (s.t === "circle") {
      const sn = snapPoint(raw, { exclude: self, free });
      s.r = Math.max(Math.hypot(sn.x - s.cx, sn.y - s.cy), 1 / 64);
      curSnap = sn;
      op.hud = "R " + fmtLen(s.r) + "   ⌀ " + fmtLen(s.r * 2);
    } else if (s.t === "dim") {
      if (op.key === "off") {
        const sn = snapPoint(raw, { gridOnly: true, free });
        Object.assign(s, dimFromCursor(resolvePt(s.a), resolvePt(s.b), sn));
      } else {
        const sn = snapPoint(raw, { exclude: self, free });
        s[op.key as "a" | "b"] = toPt(sn);
        curSnap = sn;
        if (op.key === "a") {
          // the dimension line stays where it was
          if (o.mode === "h") s.off = o.a.y + o.off - sn.y;
          else if (o.mode === "v") s.off = o.a.x + o.off - sn.x;
        }
      }
      op.hud = fmtLen(dimGeom(s).value);
    }
  }
  function touches(s: Shape, bb: G.Box, r: G.Box) {
    if (bb.x1 < r.x0 || bb.x0 > r.x1 || bb.y1 < r.y0 || bb.y0 > r.y1) return false;
    if (s.t === "slice") return false; // dragging a box inside a slice must not pick up the slice
    if (s.t !== "line") return true;
    const a = { x: s.x1, y: s.y1 },
      b = { x: s.x2, y: s.y2 },
      inR = (p: Pt) => p.x >= r.x0 && p.x <= r.x1 && p.y >= r.y0 && p.y <= r.y1;
    if (inR(a) || inR(b)) return true;
    const c = [
      { x: r.x0, y: r.y0 },
      { x: r.x1, y: r.y0 },
      { x: r.x1, y: r.y1 },
      { x: r.x0, y: r.y1 },
    ];
    for (let i = 0; i < 4; i++) if (segIntersect(a, b, c[i], c[(i + 1) % 4])) return true;
    return false;
  }
  function selectUp(e: PointerEvent) {
    const o = op;
    op = null;
    curSnap = null;
    if (o.type === "marquee") {
      if (Math.hypot(o.b.sx - o.a.sx, o.b.sy - o.a.sy) >= 4) {
        const a = s2w(o.a.sx, o.a.sy),
          b = s2w(o.b.sx, o.b.sy);
        const r = { x0: Math.min(a.x, b.x), y0: Math.min(a.y, b.y), x1: Math.max(a.x, b.x), y1: Math.max(a.y, b.y) };
        const crossing = o.b.sx < o.a.sx,
          out = new Set<string>(e.shiftKey ? o.base : []);
        for (const s of doc.shapes) {
          const bb = bbox(s),
            inside = bb.x0 >= r.x0 && bb.x1 <= r.x1 && bb.y0 >= r.y0 && bb.y1 <= r.y1;
          if (inside || (crossing && touches(s, bb, r))) out.add(s.id);
        }
        sel = out;
      }
      selectionChanged();
    } else if (o.started) afterChange();
    else if (o.type === "move" && o.was && sel.size > 1) {
      sel = new Set([o.hitId]);
      selectionChanged();
    }
    requestDraw();
  }

  /* ----- text labels ----- */
  const TEXT_IN = [1 / 4, 3 / 8, 1 / 2, 3 / 4, 1, 1.5, 2, 3, 4, 6, 9, 12, 18, 24];
  const TEXT_MM = [5, 8, 10, 15, 20, 25, 40, 50, 75, 100, 150, 200, 300, 500].map((v) => v / MM);
  function defaultTextSize() {
    const want = 16 / cam.z,
      list = doc.units === "mm" ? TEXT_MM : TEXT_IN;
    return list.reduce((a, b) => (Math.abs(b - want) < Math.abs(a - want) ? b : a));
  }
  function openText(x: number, y: number, existing?: Extract<Shape, { t: "text" }>) {
    closeText(true);
    const inp = textInput,
      size = existing ? existing.size : defaultTextSize();
    editing = { id: existing ? existing.id : null, x, y, size };
    const p = w2s({ x, y }),
      px = clamp(size * cam.z, 12, 64);
    inp.style.fontSize = px + "px";
    inp.style.height = Math.round(px * 1.35) + "px";
    inp.style.left = Math.max(0, p.x - 4) + "px";
    inp.style.top = Math.max(0, p.y - px * 1.08) + "px";
    inp.value = existing ? existing.text : "";
    inp.hidden = false;
    inp.focus();
    inp.select();
    requestDraw();
  }
  function closeText(commit: boolean) {
    if (!editing) return;
    const inp = textInput,
      val = inp.value.trim().slice(0, 200),
      ed = editing;
    editing = null;
    inp.hidden = true;
    if (commit) {
      const s = ed.id ? byId(ed.id) : null;
      if (s && s.t === "text") {
        if (!val) {
          pushUndo();
          doc.shapes = doc.shapes.filter((x) => x.id !== s.id);
          afterChange();
        } else if (val !== s.text) {
          pushUndo();
          s.text = val;
          afterChange();
        }
      } else if (!ed.id && val) {
        pushUndo();
        const made = addShape({ t: "text", x: ed.x, y: ed.y, text: val, size: ed.size });
        sel = new Set([made.id]);
        afterChange();
      }
    }
    requestDraw();
  }

  /* ================= pointer, wheel, keyboard ================= */
  function pos(e: { clientX: number; clientY: number }) {
    const r = canvas.getBoundingClientRect();
    return { sx: e.clientX - r.left, sy: e.clientY - r.top };
  }
  function setMouse(sx: number, sy: number) {
    mouse.sx = sx;
    mouse.sy = sy;
    const w = s2w(sx, sy);
    mouse.wx = w.x;
    mouse.wy = w.y;
    mouse.inside = true;
  }
  function zoomAt(sx: number, sy: number, f: number) {
    const before = s2w(sx, sy);
    cam.z = clamp(cam.z * f, MIN_Z, MAX_Z);
    cam.x = before.x - (sx - W / 2) / cam.z;
    cam.y = before.y + (sy - H / 2) / cam.z;
    if (editing) closeText(true);
    updateReadout();
    requestDraw();
  }
  function fitTo(b: G.Box | null, maxZ = 60) {
    const top = RULER + (doc.example ? 62 : 0),
      pad = 34;
    const vw = Math.max(60, W - RULER - pad * 2),
      vh = Math.max(60, H - top - pad * 2);
    if (!b) {
      cam.z = clamp(Math.min(vw / 96, vh / 48), MIN_Z, MAX_Z);
      cam.x = 42;
      cam.y = 20;
    } else {
      cam.z = clamp(Math.min(vw / Math.max(b.x1 - b.x0, 1e-3), vh / Math.max(b.y1 - b.y0, 1e-3)), MIN_Z, maxZ);
      cam.x = (b.x0 + b.x1) / 2 - RULER / 2 / cam.z;
      cam.y = (b.y0 + b.y1) / 2 + top / 2 / cam.z;
    }
    updateReadout();
    requestDraw();
  }
  const zoomFit = () => fitTo(docBounds());

  function onDown(e: PointerEvent) {
    const { sx, sy } = pos(e);
    e.preventDefault();
    if (!toastSticky) hideToast();
    if (editing) closeText(true);
    canvas.focus({ preventScroll: true });
    try {
      canvas.setPointerCapture(e.pointerId);
    } catch {}
    pointers.set(e.pointerId, { sx, sy });
    setMouse(sx, sy);
    if (pointers.size === 2) {
      // second finger: pinch to zoom, and drop whatever the first finger began
      if (op && op.pid != null) cancelOp();
      const [a, b] = [...pointers.values()];
      nav = { type: "pinch", d0: Math.max(10, Math.hypot(a.sx - b.sx, a.sy - b.sy)), z0: cam.z, w0: s2w((a.sx + b.sx) / 2, (a.sy + b.sy) / 2) };
      return;
    }
    if (pointers.size > 2 || nav) return;
    if (e.button === 1 || (e.button === 0 && (spaceDown || tool === "pan"))) {
      nav = { type: "pan", sx, sy, x: cam.x, y: cam.y };
      updateCursor();
      return;
    }
    if (e.button === 2) {
      if (op) cancelOp();
      return;
    }
    if (e.button !== 0) return;
    toolDown(e, sx, sy);
    updateHint();
    updateCursor();
    requestDraw();
  }
  function onMove(e: PointerEvent) {
    const { sx, sy } = pos(e);
    if (pointers.has(e.pointerId)) pointers.set(e.pointerId, { sx, sy });
    setMouse(sx, sy);
    if (nav) {
      if (nav.type === "pan") {
        cam.x = nav.x - (sx - nav.sx) / cam.z;
        cam.y = nav.y + (sy - nav.sy) / cam.z;
      } else if (nav.type === "pinch" && pointers.size >= 2) {
        const [a, b] = [...pointers.values()],
          cx = (a.sx + b.sx) / 2,
          cy = (a.sy + b.sy) / 2;
        cam.z = clamp((nav.z0 * Math.hypot(a.sx - b.sx, a.sy - b.sy)) / nav.d0, MIN_Z, MAX_Z);
        cam.x = nav.w0.x - (cx - W / 2) / cam.z;
        cam.y = nav.w0.y + (cy - H / 2) / cam.z;
      }
      updateReadout();
      requestDraw();
      return;
    }
    if (tool === "select") {
      if (op) selectMove(e, sx, sy);
      else if (e.pointerType !== "touch") {
        hoverHandle = hitHandle(sx, sy, 8);
        const s = hoverHandle ? null : pick(s2w(sx, sy));
        hover = s ? s.id : null;
      }
    } else if (tool === "offset") offsetMove(e, sx, sy);
    else if (tool !== "pan" && tool !== "text") {
      curSnap = opSnap(e, sx, sy);
    } else if (tool === "text") curSnap = snapPoint(s2w(sx, sy), { free: e.ctrlKey || e.metaKey });
    updateReadout();
    updateCursor();
    requestDraw();
  }
  function onUp(e: PointerEvent) {
    const had = pointers.has(e.pointerId);
    pointers.delete(e.pointerId);
    if (nav) {
      if (nav.type === "pan" || pointers.size === 0) nav = null;
      else if (nav.type === "pinch" && pointers.size < 2) nav = { type: "wait" };
      updateCursor();
      return;
    }
    if (!had) return;
    const { sx, sy } = pos(e);
    if (tool === "select") {
      if (op && op.pid === e.pointerId) selectUp(e);
    } else if (tool === "text") {
      if (e.button === 0) {
        const sn = snapPoint(s2w(sx, sy), { free: e.ctrlKey || e.metaKey });
        openText(sn.x, sn.y);
      }
    } else if (tool === "offset") {
      if (op && op.type === "offset" && op.stage === "drag" && op.pid === e.pointerId && op.down) {
        const moved = Math.hypot(sx - op.down.sx, sy - op.down.sy);
        op.pid = null;
        op.down = null;
        if (moved > 6) {
          const r = offsetAt(e, sx, sy);
          if (Math.abs(r.d) > EPS) commitOffset(r.d);
        }
      }
    } else if (op && op.pid === e.pointerId && op.down) {
      const moved = Math.hypot(sx - op.down.sx, sy - op.down.sy);
      op.pid = null;
      op.down = null;
      if (moved > 6) {
        // press, drag, release works as well as click, click
        const sn = opSnap(e, sx, sy);
        curSnap = sn;
        if (op.type === "measure") {
          op.p1 = { x: sn.x, y: sn.y };
          op.stage = 2;
        } else commitOp(sn, { drag: true });
      }
    }
    updateHint();
    updateCursor();
    requestDraw();
  }
  let wheelMode = "zoom",
    wheelAt = 0;
  function onWheel(e: WheelEvent) {
    e.preventDefault();
    const { sx, sy } = pos(e),
      now = performance.now();
    const wd = (e as any).wheelDeltaY as number | undefined;
    if (now - wheelAt > 250) {
      // decide once per gesture: a wheel zooms, a trackpad swipe pans
      const mouseWheel = e.deltaMode === 1 || (typeof wd === "number" && wd !== 0 && Math.abs(wd) % 120 === 0 && e.deltaX === 0);
      wheelMode = mouseWheel ? "zoom" : "pan";
    }
    wheelAt = now;
    if (e.ctrlKey || e.metaKey) {
      zoomAt(sx, sy, Math.exp(-e.deltaY * (e.deltaMode === 1 ? 0.05 : 0.01)));
      return;
    }
    if (wheelMode === "zoom") {
      const ticks = e.deltaMode === 1 ? -e.deltaY / 3 : typeof wd === "number" && wd ? wd / 120 : -e.deltaY / 100;
      zoomAt(sx, sy, Math.pow(1.18, clamp(ticks, -4, 4)));
    } else {
      const k = e.deltaMode === 1 ? 30 : 1;
      cam.x += ((e.shiftKey ? e.deltaY : e.deltaX) * k) / cam.z;
      cam.y -= ((e.shiftKey ? 0 : e.deltaY) * k) / cam.z;
      if (editing) closeText(true);
      setMouse(sx, sy);
      updateReadout();
      requestDraw();
    }
  }
  function onDbl(e: MouseEvent) {
    if (tool !== "select") return;
    const { sx, sy } = pos(e),
      s = pick(s2w(sx, sy));
    if (s && s.t === "text") {
      sel = new Set([s.id]);
      selectionChanged();
      openText(s.x, s.y, s);
    }
  }
  function onKey(e: KeyboardEvent) {
    const t = e.target as HTMLElement | null,
      tag = t && t.tagName;
    if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA" || (t && t.isContentEditable)) return;
    if (tag === "BUTTON" && (e.key === " " || e.key === "Enter")) return;
    if (t && t.closest && t.closest("[role=menu]")) return;
    const mod = e.ctrlKey || e.metaKey,
      k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    const stop = () => {
      e.preventDefault();
    };

    if (op && TYPED_LABEL[op.type] && !mod && !e.altKey) {
      // typing a size while drawing
      if (typed ? /^[0-9a-z .,/'"<×-]$/i.test(e.key) : /^[0-9.]$/.test(e.key)) {
        typed += e.key;
        stop();
        requestDraw();
        return;
      }
      if (typed && e.key === "Backspace") {
        typed = typed.slice(0, -1);
        stop();
        requestDraw();
        return;
      }
      if (typed && e.key === "Enter") {
        stop();
        commitTyped();
        return;
      }
    }
    if (mod) {
      if (k === "z") {
        stop();
        if (e.shiftKey) redo();
        else undo();
      } else if (k === "y") {
        stop();
        redo();
      } else if (k === "c") {
        copySel();
      } else if (k === "x") {
        copySel();
        sel = new Set(withContents(selList()).map((s) => s.id));
        deleteSel();
      } else if (k === "v") {
        stop();
        paste();
      } else if (k === "d") {
        stop();
        duplicateSel();
      } else if (k === "a") {
        stop();
        setTool("select");
        sel = new Set(doc.shapes.map((s) => s.id));
        selectionChanged();
      }
      return;
    }
    if (e.altKey) return;
    // with the sheet out of sight, only what makes sense for the model
    if (prefs.layout === "model" && !["3", "Escape", "Delete", "Backspace"].includes(k)) return;
    switch (k) {
      case "3":
        setLayout(prefs.layout === "sheet" ? "split" : prefs.layout === "split" ? "model" : "sheet");
        return;
      case "w":
        setTool("slice");
        return;
      case " ":
        stop();
        if (!spaceDown) {
          spaceDown = true;
          updateCursor();
        }
        return;
      case "Escape":
        if (typed) {
          typed = "";
          requestDraw();
        } else if (op) cancelOp();
        else if (tool !== "select") setTool("select");
        else if (sel.size) {
          sel = new Set();
          selectionChanged();
        }
        return;
      case "Enter":
        if (op && op.type === "line") cancelOp();
        else if (op && op.type === "offset") {
          // Enter alone reuses the last distance
          stop();
          const last = prefs.offsetDist > 0 ? prefs.offsetDist : 0;
          if (op.stage === "drag" && !last) toast("Type a distance, then press Enter.");
          else if (!commitOffset(op.stage === "armed" ? op.d : op.side * last)) toast("There is no room for another circle inside this one.");
        }
        return;
      case "Tab":
        if (tool === "board") {
          stop();
          const order: BoardSide[] = ["left", "center", "right"];
          prefs.boardSide = order[(order.indexOf(prefs.boardSide) + 1) % 3];
          savePrefs();
          renderBoardOpts();
          requestDraw();
        }
        return;
      case "Delete":
      case "Backspace":
        stop();
        deleteSel();
        return;
      case "ArrowLeft":
      case "ArrowRight":
      case "ArrowUp":
      case "ArrowDown": {
        if (!sel.size) return;
        stop();
        const st = (snapStep() || 1 / 16) * (e.shiftKey ? 10 : 1);
        nudge(k === "ArrowLeft" ? -st : k === "ArrowRight" ? st : 0, k === "ArrowUp" ? st : k === "ArrowDown" ? -st : 0);
        return;
      }
      case "v":
        setTool("select");
        return;
      case "h":
        setTool("pan");
        return;
      case "l":
        setTool("line");
        return;
      case "r":
        setTool("rect");
        return;
      case "b":
        setTool("board");
        return;
      case "c":
        setTool("circle");
        return;
      case "o":
        setTool("offset");
        return;
      case "d":
        setTool("dim");
        return;
      case "m":
        setTool("measure");
        return;
      case "t":
        setTool("text");
        return;
      case "f":
        zoomFit();
        return;
      case "s":
        toggleObjSnap();
        return;
      case "+":
      case "=":
        zoomAt(W / 2, H / 2, 1.25);
        return;
      case "-":
      case "_":
        zoomAt(W / 2, H / 2, 0.8);
        return;
    }
  }
  const onKeyUp = (e: KeyboardEvent) => {
    if (e.key === " ") {
      spaceDown = false;
      updateCursor();
    }
  };
  const onBlur = () => {
    spaceDown = false;
    updateCursor();
  };

  /* ================= status line ================= */
  function updateCursor() {
    let c = "crosshair";
    if (nav && nav.type === "pan") c = "grabbing";
    else if (spaceDown || tool === "pan") c = "grab";
    else if (tool === "text") c = "text";
    else if (tool === "offset") c = hoverEdge && !(op && op.stage === "drag") ? "pointer" : "crosshair";
    else if (tool === "select") {
      c = "default";
      if (op && op.type === "move" && op.started) c = "move";
      else if (hoverHandle) c = hoverHandle.key === "rot" ? "grab" : hoverHandle.key === "off" ? "move" : "crosshair";
      else if (hover) c = "move";
    }
    if (canvas.style.cursor !== c) canvas.style.cursor = c;
  }
  function hintText() {
    const drawing = !!op;
    switch (tool) {
      case "select":
        return "Click a part to select it, drag to move it. Drag on empty paper to box-select. Shift adds to the selection.";
      case "pan":
        return "Drag to slide the sheet. Scroll or pinch to zoom.";
      case "line":
        return drawing
          ? "Click the next point, or type a length (36, 3 1/2, 900mm) and press Enter. Shift locks the angle. Esc ends the line."
          : "Click where the line starts.";
      case "rect":
        return drawing ? "Click the opposite corner, or type width,height (24,36) and press Enter. Shift makes a square." : "Click one corner of the rectangle.";
      case "board":
        return drawing
          ? "Click where the board ends, or type its length and press Enter. Tab flips which side the body sits on."
          : "Click where one end of the board starts. Pick its width below.";
      case "circle":
        return drawing ? "Click to set the radius, or type it and press Enter." : "Click the center of the circle.";
      case "offset": {
        const last = prefs.offsetDist > 0 ? fmtLen(prefs.offsetDist) : "";
        if (!op) return "Click a line, the edge of a part, or a circle to copy it in parallel." + (last ? " The last distance was " + last + "." : "");
        if (op.stage === "drag")
          return "Move to the side you want and click, or type the distance and press Enter." + (last ? " Enter alone reuses " + last + "." : "");
        return "Press Enter for another at " + fmtLen(Math.abs(op.d)) + ", type a different distance, or click another line. Esc stops.";
      }
      case "dim":
        return !drawing
          ? "Click two points to measure between them, or click an edge to dimension it."
          : op.stage === 1
            ? "Click the second point."
            : "Move to where the dimension should sit, then click. Above or below measures across, beside measures up.";
      case "measure":
        return drawing && op.stage === 1 ? "Click the second point." : "Click two points to read the distance. Nothing is added to the drawing.";
      case "text":
        return "Click where the label goes, type it, press Enter.";
      case "slice":
        return drawing
          ? "Click the opposite corner. Everything inside becomes the " + VIEWS[sliceView].label.toLowerCase() + " view."
          : "Drag a frame around one view of the piece. Pick which side it shows below.";
    }
  }
  function updateReadout() {
    const st = snapStep(),
      r = st || 1 / 16,
      round = (v: number) => Math.round(v / r) * r;
    const p = curSnap || { x: round(mouse.wx), y: round(mouse.wy) };
    const next = (mouse.inside ? "X " + fmtLen(p.x) + "   Y " + fmtLen(p.y) + "   ·   " : "") + (st ? "grid " + fmtLen(st) : "grid snap off");
    if (next !== readout) {
      readout = next;
      for (const l of readoutListeners) l();
    }
  }

  /* ================= properties panel ================= */
  type FieldDef = {
    k: string;
    label: string;
    type: FieldView["type"];
    wide?: boolean;
    /** A length that may be left blank. */
    blank?: string;
    tip?: string;
    options?: { value: string; label: string }[];
    show?: (s: any) => boolean;
    get: (s: any) => any;
    set?: (s: any, v: any) => void | false;
  };
  const keepCorner = (s: RectShape, fn: () => void) => {
    const b = rectCorners(s)[0];
    fn();
    const a = rectCorners(s)[0];
    s.cx += b.x - a.x;
    s.cy += b.y - a.y;
  };
  const posX: FieldDef = { k: "x", label: "Left edge (X)", type: "len", get: (s) => bbox(s).x0, set: (s, v) => translate(s, v - bbox(s).x0, 0) };
  const posY: FieldDef = { k: "y", label: "Bottom edge (Y)", type: "len", get: (s) => bbox(s).y0, set: (s, v) => translate(s, 0, v - bbox(s).y0) };
  // moving a slice by typing takes its contents along, like dragging it does
  const carry = (s: Shape, dx: number, dy: number) => withContents([s]).forEach((c) => translate(c, dx, dy));
  const setOr = (key: "depth" | "setback", min: number) => (s: any, v: number | null) => {
    if (v == null) delete s[key];
    else if (v < min) return false;
    else s[key] = v;
  };
  const textOr = (k: "name" | "piece", label: string, tip?: string): FieldDef => ({
    k, label, tip, type: "text", wide: true, get: (s) => s[k] || "",
    set: (s, v) => {
      if (v) s[k] = v;
      else delete s[k];
    },
  });
  const inSlice = (s: Shape) => !!sliceOf(s, doc.shapes);
  const DEPTH: FieldDef[] = [
    {
      k: "depth", label: "Depth", type: "len", blank: "auto", show: inSlice, get: (s) => s.depth, set: setOr("depth", 1 / 64),
      tip: "How far the part runs into the sheet, for the 3D model. Leave blank to read it from another view. On a circle inside a part, blank means a hole.",
    },
    {
      k: "setback", label: "Set back", type: "len", blank: "auto", show: inSlice, get: (s) => s.setback, set: setOr("setback", 0),
      tip: "From the near face of the whole piece to the near face of this part.",
    },
    {
      k: "mirror", label: "Same on the far side", type: "bool", show: (s) => inSlice(s) && s.depth != null, get: (s) => !!s.mirror,
      set: (s, v) => {
        if (v) s.mirror = true;
        else delete s.mirror;
      },
    },
  ];
  const FIELDS: Record<Shape["t"], FieldDef[]> = {
    slice: [
      {
        k: "view", label: "Shows the piece from", type: "choice", wide: true, get: (s) => s.view, set: (s, v) => (isView(v) ? void (s.view = v) : false),
        options: VIEW_ORDER.map((v) => ({ value: v, label: VIEWS[v].label + " (" + VIEWS[v].also + ")" })),
      },
      textOr("name", "Name", "What this view is for, such as Frame plan. A piece can have several views from the same side."),
      textOr("piece", "Piece", "Which build this view belongs to, when the sheet holds more than one. Slices with the same piece name make one 3D model."),
      { k: "w", label: "Width", type: "len", get: (s) => s.w, set: (s, v) => (v > 0 ? keepCorner(s, () => void (s.w = v)) : false) },
      { k: "h", label: "Height", type: "len", get: (s) => s.h, set: (s, v) => (v > 0 ? keepCorner(s, () => void (s.h = v)) : false) },
      { k: "x", label: "Left edge (X)", type: "len", get: (s) => bbox(s).x0, set: (s, v) => carry(s, v - bbox(s).x0, 0) },
      { k: "y", label: "Bottom edge (Y)", type: "len", get: (s) => bbox(s).y0, set: (s, v) => carry(s, 0, v - bbox(s).y0) },
    ],
    rect: [
      textOr("name", "Name"),
      { k: "w", label: "Width", type: "len", get: (s) => s.w, set: (s, v) => (v > 0 ? keepCorner(s, () => void (s.w = v)) : false) },
      { k: "h", label: "Height", type: "len", get: (s) => s.h, set: (s, v) => (v > 0 ? keepCorner(s, () => void (s.h = v)) : false) },
      posX,
      posY,
      { k: "rot", label: "Tilt", type: "ang", get: (s) => s.rot || 0, set: (s, v) => void (s.rot = normAng(v)) },
      { k: "fill", label: "Shaded as wood", type: "bool", get: (s) => s.fill !== false, set: (s, v) => void (s.fill = !!v) },
      ...DEPTH,
    ],
    line: [
      {
        k: "len",
        label: "Length",
        type: "len",
        get: (s) => Math.hypot(s.x2 - s.x1, s.y2 - s.y1),
        set: (s, v) => {
          if (!(v > 0)) return false;
          const L = Math.hypot(s.x2 - s.x1, s.y2 - s.y1) || 1,
            ux = (s.x2 - s.x1) / L,
            uy = (s.y2 - s.y1) / L;
          s.x2 = s.x1 + (L < EPS ? 1 : ux) * v;
          s.y2 = s.y1 + (L < EPS ? 0 : uy) * v;
        },
      },
      {
        k: "ang",
        label: "Angle",
        type: "ang",
        get: (s) => normAng(deg(Math.atan2(s.y2 - s.y1, s.x2 - s.x1))),
        set: (s, v) => {
          const L = Math.hypot(s.x2 - s.x1, s.y2 - s.y1),
            z0 = (n: number) => (Math.abs(n) < 1e-12 ? 0 : n);
          s.x2 = s.x1 + z0(Math.cos(rad(v))) * L;
          s.y2 = s.y1 + z0(Math.sin(rad(v))) * L;
        },
      },
      { k: "x1", label: "Start X", type: "len", get: (s) => s.x1, set: (s, v) => void (s.x1 = v) },
      { k: "y1", label: "Start Y", type: "len", get: (s) => s.y1, set: (s, v) => void (s.y1 = v) },
      { k: "x2", label: "End X", type: "len", get: (s) => s.x2, set: (s, v) => void (s.x2 = v) },
      { k: "y2", label: "End Y", type: "len", get: (s) => s.y2, set: (s, v) => void (s.y2 = v) },
    ],
    circle: [
      { k: "r", label: "Radius", type: "len", get: (s) => s.r, set: (s, v) => (v > 0 ? void (s.r = v) : false) },
      { k: "d", label: "Diameter", type: "len", get: (s) => s.r * 2, set: (s, v) => (v > 0 ? void (s.r = v / 2) : false) },
      { k: "cx", label: "Center X", type: "len", get: (s) => s.cx, set: (s, v) => void (s.cx = v) },
      { k: "cy", label: "Center Y", type: "len", get: (s) => s.cy, set: (s, v) => void (s.cy = v) },
      ...DEPTH,
      { ...textOr("name", "Name"), show: (s) => inSlice(s) },
    ],
    dim: [
      { k: "val", label: "Measures", type: "ro", get: (s) => fmtLen(dimGeom(s).value) },
      { k: "mode", label: "Direction", type: "ro", get: (s) => ({ h: "Across", v: "Up and down", aligned: "Point to point" })[s.mode as "h"] },
      { k: "off", label: "Offset from the points", type: "len", wide: true, get: (s) => s.off, set: (s, v) => void (s.off = v) },
    ],
    text: [
      { k: "text", label: "Label", type: "text", wide: true, get: (s) => s.text, set: (s, v) => (v ? void (s.text = v) : false) },
      { k: "size", label: "Letter height", type: "len", wide: true, get: (s) => s.size, set: (s, v) => (v > 0 ? void (s.size = v) : false) },
      { k: "x", label: "X", type: "len", get: (s) => s.x, set: (s, v) => void (s.x = v) },
      { k: "y", label: "Y", type: "len", get: (s) => s.y, set: (s, v) => void (s.y = v) },
    ],
  };
  const KIND: Record<Shape["t"], string> = { rect: "Rectangle", line: "Line", circle: "Circle", dim: "Dimension", text: "Text label", slice: "Slice" };
  const fieldText = (d: FieldDef, s: Shape) => {
    const v = d.get(s);
    if (v == null) return "";
    return d.type === "len" ? fmtField(v) : d.type === "ang" ? trimNum(v, 2) : String(v);
  };
  function inspectorView(): InspectorView {
    const list = selList();
    if (!list.length) return { mode: "none" };
    if (list.length > 1) {
      const b = docBounds(list)!;
      return { mode: "multi", count: list.length, size: fmtLen(b.x1 - b.x0) + " × " + fmtLen(b.y1 - b.y0) };
    }
    const s = list[0];
    return {
      mode: "one",
      id: s.id,
      kind: KIND[s.t],
      fields: FIELDS[s.t].filter((d) => !d.show || d.show(s)).map((d) => ({
        k: d.k,
        label: d.label,
        type: d.type,
        wide: !!d.wide,
        value: d.type === "bool" ? !!d.get(s) : d.type === "ro" ? String(d.get(s)) : fieldText(d, s),
        placeholder: d.blank,
        tip: d.tip,
        options: d.options,
        unit: d.type === "len" ? doc.units : d.type === "ang" ? "°" : undefined,
      })),
    };
  }
  /** Applies a value typed into the properties panel. Returns the field's text as it now reads. */
  function commitField(k: string, raw: string | boolean): { ok: boolean; text?: string } {
    const list = selList();
    if (list.length !== 1) return { ok: false };
    const s = list[0],
      d = FIELDS[s.t].find((d) => d.k === k);
    if (!d || !d.set) return { ok: false };
    let v: any;
    if (d.type === "bool") v = !!raw;
    else if (d.type === "choice") v = String(raw);
    else if (d.blank && !String(raw).trim()) v = undefined;
    else if (d.type === "text") v = String(raw).trim().slice(0, 120);
    else if (d.type === "ang") {
      v = parseFloat(String(raw));
      if (!Number.isFinite(v)) return { ok: false, text: fieldText(d, s) };
    } else {
      v = parseLen(String(raw), doc.units);
      if (!Number.isFinite(v)) return { ok: false, text: fieldText(d, s) };
    }
    const cur = d.get(s);
    if (typeof v === "number" && typeof cur === "number" ? Math.abs(v - cur) < 1e-9 : v === cur) return { ok: true, text: fieldText(d, s) };
    const before = snapshot();
    if (d.set(s, v) === false) return { ok: false, text: fieldText(d, s) };
    hist.past.push(before);
    hist.future.length = 0;
    afterChange();
    const now = byId(s.id);
    return { ok: true, text: now ? fieldText(d, now) : undefined };
  }
  /** Arrow up/down in a numeric field: one grid step (or one degree), then commit. */
  function stepField(k: string, raw: string, dir: 1 | -1) {
    const s = selList()[0],
      d = s && FIELDS[s.t].find((d) => d.k === k);
    if (!d || d.type === "text" || d.type === "choice" || d.type === "bool" || d.type === "ro") return null;
    const cur = d.type === "ang" ? parseFloat(raw) : parseLen(raw, doc.units);
    if (!Number.isFinite(cur)) return null;
    const st = d.type === "ang" ? 1 : snapStep() || 1 / 16,
      next = cur + dir * st;
    return commitField(k, d.type === "ang" ? trimNum(next, 2) : fmtField(next));
  }
  function partsView(): PartRow[] {
    const groups = new Map<string, PartRow & { a: number; b: number }>();
    for (const s of doc.shapes) {
      if (s.t !== "rect") continue;
      const a = Math.min(s.w, s.h),
        b = Math.max(s.w, s.h),
        key = (s.name || "") + "|" + a.toFixed(4) + "|" + b.toFixed(4);
      let g = groups.get(key);
      if (!g) groups.set(key, (g = { key, count: 0, name: s.name || "Unnamed part", a, b, size: "", ids: [] }));
      g.ids.push(s.id);
      g.count++;
    }
    return [...groups.values()].map((g) => ({ key: g.key, count: g.count, name: g.name, size: bare(g.a) + " × " + fmtLen(g.b), ids: g.ids }));
  }

  /* ================= top bar ================= */
  const BOARD_IN: [number, string][] = [
    [0.75, "1× stock on edge"],
    [1.5, "2× stock on edge (a 2×4 is 1 1/2 × 3 1/2)"],
    [2.5, "the face of a 1×3 or 2×3"],
    [3.5, "the face of a 2×4 or 4×4"],
    [5.5, "the face of a 2×6"],
    [7.25, "the face of a 2×8"],
  ];
  const BOARD_MM: [number, string][] = [18, 38, 63, 89, 140, 184].map((v) => [v / MM, v + " mm stock"]);
  function toggleObjSnap() {
    prefs.objSnap = !prefs.objSnap;
    savePrefs();
    updateButtons();
    requestDraw();
  }
  function setUnits(u: Units) {
    if (doc.units === u) return;
    doc.units = u;
    renderStepSelect();
    renderBoardOpts();
    renderOffsetOpts();
    afterChange();
    updateReadout();
  }

  let toastState: { id: number; msg: string; actions: { label: string; fn: () => void }[] } | null = null;
  let toastTimer = 0,
    toastSticky = false,
    toastSeq = 0;
  function hideToast() {
    if (!toastState) return;
    toastState = null;
    clearTimeout(toastTimer);
    toastSticky = false;
    emit();
  }
  function toast(msg: string, actions?: { label: string; fn: () => void }[], sticky?: boolean) {
    toastState = { id: ++toastSeq, msg, actions: actions || [] };
    toastSticky = !!sticky;
    clearTimeout(toastTimer);
    if (!sticky) toastTimer = window.setTimeout(hideToast, actions && actions.length ? 8000 : 3600);
    emit();
  }

  /* ================= files ================= */
  const fileSlug = () =>
    (doc.name || "drawing")
      .trim()
      .replace(/[^\p{L}\p{N} ._-]+/gu, "")
      .replace(/\s+/g, " ")
      .slice(0, 60) || "drawing";
  function saveFile(filename: string, data: Blob | string) {
    const url = URL.createObjectURL(data instanceof Blob ? data : new Blob([data]));
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 3000);
  }
  /** Draws the whole drawing on a white sheet, off screen. Used for the PNG export and for Claude's render tool. */
  function renderImage(o: { maxW: number; maxH: number; margin: number; caption: boolean; highlight?: Set<string>; labels?: boolean; scale: number }) {
    const b = docBounds();
    if (!b) return null;
    const bw = Math.max(b.x1 - b.x0, 1e-3),
      bh = Math.max(b.y1 - b.y0, 1e-3),
      cap = o.caption ? 64 : 0;
    const z = clamp(Math.min((o.maxW - o.margin * 2) / bw, (o.maxH - o.margin * 2 - cap) / bh), 0.5, 240);
    const pw = Math.ceil(bw * z + o.margin * 2),
      ph = Math.ceil(bh * z + o.margin * 2 + cap);
    const off = document.createElement("canvas");
    off.width = pw;
    off.height = ph;
    const keep = { ctx, W, H, dpr, UI, C, cx: cam.x, cy: cam.y, cz: cam.z };
    try {
      ctx = off.getContext("2d")!;
      W = pw;
      H = ph;
      dpr = 1;
      UI = o.scale;
      C = Object.assign({}, keep.C, PRINT);
      cam.z = z;
      cam.x = (b.x0 + b.x1) / 2;
      cam.y = (b.y0 + b.y1) / 2 - cap / 2 / z;
      ctx.fillStyle = C.paper;
      ctx.fillRect(0, 0, W, H);
      drawScene();
      if (o.highlight) for (const id of o.highlight) {
        const s = byId(id);
        if (s) outline(s, 3 * UI);
      }
      if (o.labels) {
        ctx.font = "600 " + 11 * UI + "px " + C.fontDisplay;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        for (const s of doc.shapes) {
          const bb = bbox(s),
            c = w2s({ x: (bb.x0 + bb.x1) / 2, y: (bb.y0 + bb.y1) / 2 });
          const w = ctx.measureText(s.id).width + 8 * UI;
          ctx.fillStyle = "rgba(25,35,29,.82)";
          ctx.fillRect(c.x - w / 2, c.y - 8 * UI, w, 16 * UI);
          ctx.fillStyle = "#ffffff";
          ctx.fillText(s.id, c.x, c.y + 0.5);
        }
      }
      if (o.caption) {
        ctx.fillStyle = C.ink;
        ctx.textAlign = "left";
        ctx.textBaseline = "alphabetic";
        ctx.font = "600 30px " + C.fontDisplay;
        ctx.fillText(doc.name || "Drawing", o.margin, H - 44);
        ctx.fillStyle = C.muted;
        ctx.font = "500 20px " + C.fontBody;
        ctx.fillText("Dimensions in " + (doc.units === "mm" ? "millimetres" : "inches"), o.margin, H - 18);
      }
      return off.toDataURL("image/png");
    } finally {
      ctx = keep.ctx;
      W = keep.W;
      H = keep.H;
      dpr = keep.dpr;
      UI = keep.UI;
      C = keep.C;
      cam.x = keep.cx;
      cam.y = keep.cy;
      cam.z = keep.cz;
    }
  }
  function exportPNG() {
    const url = renderImage({ maxW: 2740, maxH: 1940, margin: 70, caption: true, scale: 2 });
    if (!url) return toast("There is nothing on the sheet to export yet.");
    const bin = atob(url.split(",")[1]),
      bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    saveFile(fileSlug() + ".png", new Blob([bytes], { type: "image/png" }));
  }
  function replaceDrawing(next: Pick<Doc, "shapes" | "name" | "units"> & { example?: boolean }, note?: string) {
    closeText(false);
    pushUndo();
    doc.shapes = next.shapes;
    doc.name = next.name;
    doc.units = next.units;
    doc.example = !!next.example;
    sel = new Set();
    op = null;
    typed = "";
    renderStepSelect();
    renderBoardOpts();
    afterChange();
    zoomFit();
    if (note) toast(note, [{ label: "Undo", fn: undo }]);
  }
  function fileAction(k: "new" | "example" | "save" | "png") {
    if (k === "new") replaceDrawing({ shapes: [], name: "Untitled drawing", units: doc.units }, "Blank sheet. Undo brings the last drawing back.");
    else if (k === "example") replaceDrawing(G.exampleDoc(), "Loaded the example bench.");
    else if (k === "save") saveFile(fileSlug() + ".json", JSON.stringify(serializeDoc(), null, 1));
    else if (k === "png") exportPNG();
  }
  async function openFile(file: File) {
    try {
      const data = JSON.parse(await file.text());
      if (!data || !Array.isArray(data.shapes)) throw new Error("not a drawing");
      const d = G.normalizeDoc(data);
      d.example = false;
      replaceDrawing(d, "Opened " + (d.name || file.name) + ".");
    } catch {
      toast("That file is not a JakeCAD drawing. Choose a .json file saved from this page.");
    }
  }
  function serializeDoc() {
    const o: any = { v: 1, name: doc.name, units: doc.units, shapes: clone(doc.shapes), rev: doc.rev || "", savedAt: doc.savedAt || 0 };
    if (doc.example) o.example = true;
    return o;
  }

  /* ================= saving =================
     Every change is written to this browser straight away. Other tabs of the same browser pick it up. */
  let localOK = true,
    localTimer = 0;
  function loadPrefs() {
    try {
      Object.assign(prefs, JSON.parse(localStorage.getItem(LS_PREFS) || "{}"));
    } catch {}
  }
  function savePrefs() {
    try {
      localStorage.setItem(LS_PREFS, JSON.stringify(prefs));
    } catch {}
  }
  function writeLocal() {
    clearTimeout(localTimer);
    localTimer = 0;
    try {
      localStorage.setItem(LS_DOC, JSON.stringify(serializeDoc()));
      localOK = true;
    } catch {
      localOK = false;
    }
    setSync();
  }
  function markChanged() {
    doc.rev = uid();
    doc.savedAt = Date.now();
    if (!localTimer) localTimer = window.setTimeout(writeLocal, 250);
    setSync();
  }
  function onStorage(e: StorageEvent) {
    if (e.key !== LS_DOC || !e.newValue || op) return;
    try {
      const data = JSON.parse(e.newValue);
      if (!data || data.rev === doc.rev) return;
      const d = G.normalizeDoc(data);
      pushUndo();
      doc = d;
      sel = new Set([...sel].filter((id) => byId(id)));
      syncDims();
      emit();
      requestDraw();
    } catch {}
  }
  function syncView() {
    if (!localOK) return { text: "Not saved: this browser blocks storage", tip: "Use File, Save a drawing file to keep your work." };
    if (doc.example && !hist.past.length) return { text: "Example · saved once you change it", tip: "Every change is kept in this browser as you work." };
    return { text: "Saved in this browser", tip: "Every change is kept in this browser as you work." };
  }

  /* ================= the 3D model ================= */
  let keepInView = false;
  function setLayout(l: Layout) {
    if (prefs.layout === l) return;
    prefs.layout = l;
    keepInView = true;
    if (l === "model") {
      closeText(true);
      if (op) cancelOp();
    }
    savePrefs();
    emit();
  }
  let modelCache: Model | null = null,
    modelKey = "";
  function modelView() {
    const m = buildModel(doc.shapes, doc.units),
      key = JSON.stringify(m);
    if (key !== modelKey) {
      modelKey = key;
      modelCache = m;
    }
    return modelCache;
  }

  /* ================= the chrome store ================= */
  function getUI(): UIState {
    if (uiCache && uiCacheV === uiVersion) return uiCache;
    const mm = doc.units === "mm";
    uiCache = {
      tool,
      units: doc.units,
      docName: doc.name,
      canUndo: hist.past.length > 0,
      canRedo: hist.future.length > 0,
      objSnap: prefs.objSnap,
      sizes: prefs.sizes,
      gridStep: String(mm ? prefs.stepMm : prefs.stepIn),
      example: doc.example,
      boardW: prefs.boardW,
      boardChips: (mm ? BOARD_MM : BOARD_IN).map(([v, tip]) => ({ value: v, label: bare(v), tip, active: Math.abs(prefs.boardW - v) < 1e-6 })),
      boardCustom: fmtField(prefs.boardW),
      boardSide: prefs.boardSide,
      offsetText: prefs.offsetDist > 0 ? fmtField(prefs.offsetDist) : "",
      hint: hintText(),
      sync: syncView(),
      inspector: inspectorView(),
      inspectorOpen: prefs.inspector !== false,
      parts: partsView(),
      toast: toastState && { id: toastState.id, msg: toastState.msg, actions: toastState.actions.map((a) => a.label) },
      link,
      activity,
      layout: prefs.layout,
      sliceView,
      slicePiece,
      pieces: pieces(),
      selection: [...sel],
      model: prefs.layout === "sheet" ? null : modelView(),
      modelDims: prefs.modelDims,
    };
    uiCacheV = uiVersion;
    return uiCache;
  }

  /* ================= start ================= */
  function resize() {
    const r = stage.getBoundingClientRect();
    dpr = Math.min(window.devicePixelRatio || 1, 3);
    const was = W;
    W = Math.max(60, Math.round(r.width));
    if (keepInView && W !== was) {
      // a panel opened or closed: show the same stretch of the sheet in the new width
      keepInView = false;
      cam.z = clamp((cam.z * W) / was, MIN_Z, MAX_Z);
      updateReadout();
    }
    H = Math.max(60, Math.round(r.height));
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
    draw();
  }
  const themed = () => {
    readColors();
    textWCache.clear();
    requestDraw();
  };
  const ac = new AbortController();
  const opt = { signal: ac.signal };
  const observers: { disconnect(): void }[] = [];
  function wire() {
    canvas.addEventListener("pointerdown", onDown, opt);
    canvas.addEventListener("pointermove", onMove, opt);
    canvas.addEventListener("pointerup", onUp, opt);
    canvas.addEventListener(
      "pointercancel",
      (e) => {
        pointers.delete(e.pointerId);
        if (!pointers.size) nav = null;
        if (op && op.pid === e.pointerId) cancelOp();
      },
      opt,
    );
    canvas.addEventListener(
      "pointerleave",
      () => {
        mouse.inside = false;
        if (!op) curSnap = null;
        hover = null;
        hoverHandle = null;
        updateReadout();
        requestDraw();
      },
      opt,
    );
    canvas.addEventListener("wheel", onWheel, { passive: false, signal: ac.signal });
    canvas.addEventListener("dblclick", onDbl, opt);
    canvas.addEventListener("contextmenu", (e) => e.preventDefault(), opt);
    window.addEventListener("keydown", onKey, opt);
    window.addEventListener("keyup", onKeyUp, opt);
    window.addEventListener("blur", onBlur, opt);
    window.addEventListener("storage", onStorage, opt);

    textInput.addEventListener(
      "keydown",
      (e) => {
        if (e.key === "Enter") {
          closeText(true);
          canvas.focus();
        } else if (e.key === "Escape") {
          closeText(false);
          canvas.focus();
        }
        e.stopPropagation();
      },
      opt,
    );
    textInput.addEventListener("blur", () => closeText(true), opt);

    const ro = new ResizeObserver(resize);
    ro.observe(stage);
    observers.push(ro);
    const mo = new MutationObserver(themed);
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "class", "style"] });
    observers.push(mo);
    window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", themed, opt);
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => !ac.signal.aborted && themed());
    document.addEventListener(
      "visibilitychange",
      () => {
        if (document.hidden && localTimer) writeLocal();
      },
      opt,
    );
    window.addEventListener(
      "pagehide",
      () => {
        if (localTimer) writeLocal();
      },
      opt,
    );
  }
  function start() {
    loadPrefs();
    let local: any = null;
    try {
      local = JSON.parse(localStorage.getItem(LS_DOC) || "null");
    } catch {
      local = null;
    }
    if (local && Array.isArray(local.shapes)) doc = G.normalizeDoc(local);
    else doc = G.exampleDoc();
    syncDims();
    readColors();
    if (window.innerWidth <= 820 && prefs.inspector == null) prefs.inspector = false;
    wire();
    resize();
    zoomFit();
    keepInView = true; // the panels beside the sheet mount after this
    updateReadout();
    updateCursor();
    emit();
  }
  start();

  /* ================= the handle Claude's commands use (see commands.ts) ================= */
  const core = {
    get doc() {
      return doc;
    },
    byId,
    bbox,
    docBounds,
    dimGeom,
    selection: () => [...sel],
    hover: () => hover,
    setSelection(ids: string[]) {
      sel = new Set(ids.filter((id) => byId(id)));
      selectionChanged();
    },
    /** Ends any gesture or text edit in progress, so a remote change does not land in the middle of one. */
    settle() {
      closeText(true);
      if (op) cancelOp();
    },
    pushUndo,
    /** Drops the last undo step and puts the drawing back as it was (for a batch that failed half way). */
    rollback() {
      const snap = hist.past.pop();
      if (snap) restore(snap);
      pruneSel();
    },
    addShape,
    cloneShapes,
    withContents,
    removeIds,
    translate,
    model: () => buildModel(doc.shapes, doc.units),
    afterChange,
    undo,
    redo,
    canUndo: () => hist.past.length > 0,
    canRedo: () => hist.future.length > 0,
    replaceDrawing,
    setUnits,
    setName(name: string) {
      doc.name = name.slice(0, 80);
      markChanged();
      emit();
    },
    keepExample() {
      doc.example = false;
    },
    zoomFit,
    zoomTo(ids: string[]) {
      const list = ids.map(byId).filter(Boolean) as Shape[];
      fitTo(list.length ? docBounds(list) : docBounds(), 120);
    },
    flash(ids: string[]) {
      const until = performance.now() + FLASH_MS;
      for (const id of ids) flashes.set(id, until);
      requestDraw();
    },
    note(text: string) {
      activity = text;
      clearTimeout(activityTimer);
      activityTimer = window.setTimeout(() => {
        activity = null;
        emit();
      }, 6000);
      emit();
    },
    render(o: RenderOptions) {
      return renderImage({
        maxW: clamp(o.maxWidth || 1400, 200, 2400),
        maxH: clamp(o.maxHeight || 1000, 200, 2400),
        margin: 40,
        caption: false,
        highlight: new Set(o.highlight || []),
        labels: !!o.labels,
        scale: 1,
      });
    },
    textW,
  };

  /* ================= what React calls ================= */
  return {
    core,
    subscribe(fn: () => void) {
      listeners.add(fn);
      return () => void listeners.delete(fn);
    },
    getUI,
    subscribeReadout(fn: () => void) {
      readoutListeners.add(fn);
      return () => void readoutListeners.delete(fn);
    },
    getReadout: () => readout,
    setLink(next: LinkState) {
      if (next.status === link.status && next.agents === link.agents) return;
      link = next;
      emit();
    },
    focus: () => canvas.focus({ preventScroll: true }),
    setTool(t: Tool) {
      if (prefs.layout === "model" && t !== "select") setLayout("split"); // drawing needs the sheet
      setTool(t);
      canvas.focus();
    },
    undo,
    redo,
    setUnits,
    setGridStep(v: string) {
      const val = v === "auto" || v === "off" ? v : parseFloat(v);
      if (doc.units === "mm") prefs.stepMm = val;
      else prefs.stepIn = val;
      savePrefs();
      updateReadout();
      emit();
      canvas.focus();
    },
    toggleObjSnap,
    toggleSizes() {
      prefs.sizes = !prefs.sizes;
      savePrefs();
      updateButtons();
      requestDraw();
    },
    toggleInspector() {
      prefs.inspector = prefs.inspector === false;
      savePrefs();
      emit();
    },
    setLayout(l: Layout) {
      setLayout(l);
      canvas.focus({ preventScroll: true });
    },
    toggleModelDims() {
      prefs.modelDims = !prefs.modelDims;
      savePrefs();
      emit();
    },
    setSliceView(v: SliceView) {
      sliceView = v;
      emit();
      canvas.focus();
      requestDraw();
    },
    /** Which piece the next slice belongs to. Without a name: start another. */
    setSlicePiece(name?: string) {
      if (name == null) {
        const used = new Set(pieces());
        let n = used.size + 1;
        while (used.has("Piece " + n)) n++;
        name = "Piece " + n;
      }
      slicePiece = name;
      sliceView = freeView(doc.shapes, slicePiece);
      emit();
      canvas.focus();
      requestDraw();
    },
    zoomIn: () => zoomAt(W / 2, H / 2, 1.3),
    zoomOut: () => zoomAt(W / 2, H / 2, 1 / 1.3),
    zoomFit,
    fileAction,
    openFile,
    setDocName(name: string) {
      doc.name = name.slice(0, 80);
      markChanged();
      emit();
    },
    startBlank: () => replaceDrawing({ shapes: [], name: "Untitled drawing", units: doc.units }, "Blank sheet. Undo brings the example back."),
    keepExample() {
      doc.example = false;
      if (doc.name === "Example workbench") doc.name = "My workbench";
      afterChange();
      zoomFit();
    },
    setBoardWidth(v: number) {
      prefs.boardW = v;
      savePrefs();
      renderBoardOpts();
      canvas.focus();
      requestDraw();
    },
    setBoardWidthText(text: string) {
      const v = parseLen(text, doc.units);
      if (v > 0) {
        prefs.boardW = v;
        savePrefs();
      }
      renderBoardOpts();
      requestDraw();
    },
    setBoardSide(side: BoardSide) {
      prefs.boardSide = side;
      savePrefs();
      renderBoardOpts();
      canvas.focus();
      requestDraw();
    },
    setOffsetText(text: string) {
      const v = parseLen(text, doc.units);
      if (v > 0) {
        prefs.offsetDist = v;
        savePrefs();
        if (op && op.type === "offset" && op.stage === "armed") op.d = (op.d < 0 ? -1 : 1) * v;
      }
      renderOffsetOpts();
      updateHint();
      requestDraw();
    },
    commitField,
    stepField,
    selectIds(ids: string[]) {
      setTool("select");
      sel = new Set(ids);
      selectionChanged();
    },
    duplicateSel,
    deleteSel,
    toastAction(i: number) {
      const a = toastState && toastState.actions[i];
      hideToast();
      a?.fn();
    },
    hideToast,
    destroy() {
      ac.abort();
      for (const o of observers) o.disconnect();
      cancelAnimationFrame(raf);
      clearTimeout(toastTimer);
      clearTimeout(activityTimer);
      if (localTimer) writeLocal();
      listeners.clear();
      readoutListeners.clear();
    },
  };
}

export type EditorCore = Editor["core"];
