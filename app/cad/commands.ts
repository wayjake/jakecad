/*
 * What Claude can do to the drawing. Runs in the browser, against the editor's core, so every change
 * goes through the same history, dimension sync and autosave as a change made by hand.
 *
 * Lengths: a number is in the drawing's current units; a string may carry its own (36, "3 1/2", "3' 2\"",
 * "900mm"). Coordinates: X to the right, Y up. Angles in degrees, counter-clockwise from +X.
 * In a batch, `as: "name"` names a new shape and "$name" refers to it in later commands.
 */
import type { EditorCore } from "./editor.ts";
import { anchorOf, clamp, rectCorners } from "./geometry.ts";
import type { Method } from "./protocol.ts";
import { sliceOf } from "./model.ts";
import type { BoardSide, Depth, DimPt, DimShape, NewShape, RectShape, Shape, SliceShape, SliceView } from "./types.ts";
import { fmtLen, parseLen, toUnits, trimNum } from "./units.ts";
import { makeBoard, normAng, rad } from "./geometry.ts";
import { isView, VIEW_ORDER, VIEWS } from "./views.ts";

type Len = number | string;
type PointIn = { x: Len; y: Len };
type DimEnd = PointIn | { shape: string; anchor: string };
type Ids = string[] | undefined;
type DepthIn = { depth?: Len | null; setback?: Len | null; mirror?: boolean };

export type Command =
  | ({ op: "add_rect"; x?: Len; y?: Len; cx?: Len; cy?: Len; width: Len; height: Len; rotation?: number; name?: string; fill?: boolean; as?: string } & DepthIn)
  | { op: "add_board"; from: PointIn; to?: PointIn; length?: Len; angle?: number; width?: Len; side?: BoardSide; name?: string; as?: string }
  | { op: "add_line"; from: PointIn; to: PointIn; as?: string }
  | ({ op: "add_circle"; cx: Len; cy: Len; r?: Len; diameter?: Len; name?: string; as?: string } & DepthIn)
  | { op: "add_slice"; view: SliceView; x: Len; y: Len; width: Len; height: Len; name?: string; piece?: string; as?: string }
  | { op: "add_dimension"; a: DimEnd; b: DimEnd; mode?: DimShape["mode"]; offset?: Len; as?: string }
  | { op: "add_text"; x: Len; y: Len; text: string; size?: Len; as?: string }
  | ({ op: "update"; id?: string } & Record<string, unknown>)
  | { op: "move"; ids?: string[]; dx?: Len; dy?: Len; to?: PointIn }
  | { op: "duplicate"; ids?: string[]; dx?: Len; dy?: Len; as?: string[] }
  | { op: "delete"; ids?: string[] }
  | { op: "set_document"; name?: string; units?: "in" | "mm" }
  | { op: "clear" };

/** Friendly anchor names, so a dimension can say {shape: "$leg", anchor: "top-left"}. */
const ANCHOR_ALIASES: Record<string, Record<string, string>> = {
  rect: {
    "bottom-left": "c0", "bottom-right": "c1", "top-right": "c2", "top-left": "c3",
    bottom: "m0", right: "m1", top: "m2", left: "m3", center: "ctr",
  },
  line: { start: "p0", end: "p1", middle: "mid" },
  circle: { center: "ctr", right: "q0", top: "q1", left: "q2", bottom: "q3" },
};

class CommandError extends Error {}
const fail = (msg: string): never => {
  throw new CommandError(msg);
};

/* ================= describing the drawing ================= */
function describe(core: EditorCore, s: Shape) {
  const u = core.doc.units,
    n = (v: number) => toUnits(v, u),
    L = (v: number) => fmtLen(v, u);
  const frame = sliceOf(s, core.doc.shapes),
    slice = frame ? { slice: frame.view, slice_id: frame.id } : {};
  const into = (d: Depth) => ({
    ...(d.depth != null ? { depth: n(d.depth) } : {}),
    ...(d.setback != null ? { setback: n(d.setback) } : {}),
    ...(d.mirror ? { mirror: true } : {}),
  });
  switch (s.t) {
    case "slice": {
      const x = s.cx - s.w / 2,
        y = s.cy - s.h / 2;
      return {
        id: s.id,
        type: "slice",
        view: s.view,
        ...(s.name ? { name: s.name } : {}),
        ...(s.piece ? { piece: s.piece } : {}),
        x: n(x),
        y: n(y),
        width: n(s.w),
        height: n(s.h),
        contains: core.withContents([s]).slice(1).map((c) => c.id),
        reads: `${VIEWS[s.view].label} slice (${s.name || VIEWS[s.view].also})${s.piece ? ` of ${s.piece}` : ""}, a ${L(s.w)} × ${L(s.h)} frame with its bottom-left at (${L(x)}, ${L(y)})`,
      };
    }
    case "rect": {
      const c0 = rectCorners(s)[0];
      return {
        id: s.id,
        type: "rect",
        ...(s.name ? { name: s.name } : {}),
        x: n(c0.x),
        y: n(c0.y),
        width: n(s.w),
        height: n(s.h),
        rotation: s.rot || 0,
        cx: n(s.cx),
        cy: n(s.cy),
        fill: s.fill !== false,
        ...slice,
        ...into(s),
        reads: `${s.name ? s.name + ": " : ""}${L(s.w)} wide × ${L(s.h)} tall, bottom-left at (${L(c0.x)}, ${L(c0.y)})${s.rot ? `, tilted ${trimNum(s.rot, 1)}°` : ""}`,
      };
    }
    case "line": {
      const len = Math.hypot(s.x2 - s.x1, s.y2 - s.y1);
      return {
        id: s.id,
        type: "line",
        x1: n(s.x1),
        y1: n(s.y1),
        x2: n(s.x2),
        y2: n(s.y2),
        length: n(len),
        angle: +normAng((Math.atan2(s.y2 - s.y1, s.x2 - s.x1) * 180) / Math.PI).toFixed(2),
        reads: `line ${L(len)} from (${L(s.x1)}, ${L(s.y1)}) to (${L(s.x2)}, ${L(s.y2)})`,
      };
    }
    case "circle":
      return { id: s.id, type: "circle", ...(s.name ? { name: s.name } : {}), cx: n(s.cx), cy: n(s.cy), r: n(s.r), diameter: n(s.r * 2), ...slice, ...into(s), reads: `circle ⌀ ${L(s.r * 2)} centered at (${L(s.cx)}, ${L(s.cy)})` };
    case "dim": {
      const g = core.dimGeom(s),
        end = (p: DimPt) => ({ x: n(p.x), y: n(p.y), ...(p.ref ? { shape: p.ref.id, anchor: p.ref.key } : {}) });
      return {
        id: s.id,
        type: "dimension",
        a: end(s.a),
        b: end(s.b),
        mode: s.mode,
        offset: n(s.off),
        value: n(g.value),
        reads: `dimension ${L(g.value)} (${{ h: "horizontal", v: "vertical", aligned: "point to point" }[s.mode]})`,
      };
    }
    case "text":
      return { id: s.id, type: "text", x: n(s.x), y: n(s.y), text: s.text, size: n(s.size), reads: `label “${s.text}”` };
  }
}
function cutList(core: EditorCore) {
  const u = core.doc.units,
    groups = new Map<string, { name: string; count: number; size: string; ids: string[] }>();
  for (const s of core.doc.shapes) {
    if (s.t !== "rect") continue;
    const a = Math.min(s.w, s.h),
      b = Math.max(s.w, s.h),
      key = (s.name || "") + "|" + a.toFixed(4) + "|" + b.toFixed(4);
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { name: s.name || "Unnamed part", count: 0, size: fmtLen(a, u) + " × " + fmtLen(b, u), ids: [] }));
    g.count++;
    g.ids.push(s.id);
  }
  return [...groups.values()];
}
function drawingInfo(core: EditorCore) {
  const d = core.doc,
    b = core.docBounds(),
    u = d.units;
  return {
    name: d.name,
    units: u,
    conventions: `Lengths are in ${u === "mm" ? "millimetres" : "inches"}. X grows to the right, Y grows up; Y = 0 is usually the floor. Rect x/y is the bottom-left corner (before any rotation).`,
    bounds: b ? { x: toUnits(b.x0, u), y: toUnits(b.y0, u), width: toUnits(b.x1 - b.x0, u), height: toUnits(b.y1 - b.y0, u) } : null,
    selection: core.selection(),
    hover: core.hover(),
    shapes: d.shapes.map((s) => describe(core, s)),
    cut_list: cutList(core),
  };
}
function modelInfo(core: EditorCore, piece?: string) {
  const m = core.model(),
    u = core.doc.units,
    n = (v: number) => toUnits(v, u);
  if (piece != null && !m.pieces.some((p) => p.name === piece)) fail(`There is no piece called "${piece}". The pieces are ${m.pieces.map((p) => `"${p.name}"`).join(", ") || "none yet"}.`);
  const mine = (q: { piece: string }) => piece == null || q.piece === piece,
    several = m.pieces.length > 1;
  return {
    units: u,
    conventions:
      "X runs west to east, Y south to north, Z up. Positions are within each piece: its middle is X = 0, Y = 0 and its lowest part stands on Z = 0. " +
      "The south slice is the front. `guessed` parts are seen from one direction only: give them a depth, or draw them in another view.",
    pieces: m.pieces.map((p) => ({ name: p.name, views: p.views, slices: p.slices, parts: p.parts })),
    issues: m.issues.filter(mine).map((i) => ({ ...(several && i.piece ? { piece: i.piece } : {}), level: i.level, text: i.text, ids: i.ids })),
    solids: m.solids.filter(mine).map((s) => ({
      ...(several ? { piece: s.piece } : {}),
      name: s.name || "Unnamed part",
      size: { x: n(s.size[0]), y: n(s.size[1]), z: n(s.size[2]) },
      at: { x: n(s.at[0]), y: n(s.at[1]), z: n(s.at[2]) },
      ...(s.holes.length ? { holes: s.holes.length } : {}),
      guessed: s.guessed,
      from_shapes: s.ids,
      reads: s.size.map((v) => fmtLen(v, u)).join(" × "),
    })),
  };
}
function selectionInfo(core: EditorCore) {
  const ids = core.selection(),
    h = core.hover();
  const hs = h ? core.byId(h) : null;
  return {
    count: ids.length,
    selected: ids.map((id) => core.byId(id)).filter(Boolean).map((s) => describe(core, s!)),
    hover: hs ? describe(core, hs) : null,
    units: core.doc.units,
  };
}

/* ================= running commands ================= */
function makeRunner(core: EditorCore) {
  const aliases = new Map<string, string>();
  const created: string[] = [],
    changed = new Set<string>(),
    deleted = new Set<string>();
  const units = () => core.doc.units;
  const len = (v: unknown, what: string) => {
    if (v == null || v === "") fail(`${what} is missing.`);
    const n = parseLen(v, units());
    if (!Number.isFinite(n)) fail(`${what}: can't read ${JSON.stringify(v)} as a length. Use a number or text like "3 1/2", "3' 2\\"", "900mm".`);
    return n;
  };
  const optLen = (v: unknown, what: string) => (v == null ? undefined : len(v, what));
  const pos = (v: unknown, what: string) => {
    const n = len(v, what);
    if (!(n > 0)) fail(`${what} must be more than zero.`);
    return n;
  };
  /** Sets, or with null clears, how a part continues into the sheet. */
  const depthOf = (s: Depth, c: any, at: string) => {
    if (c.depth === null) delete s.depth;
    else if (c.depth !== undefined) s.depth = pos(c.depth, at + " depth");
    if (c.setback === null) delete s.setback;
    else if (c.setback !== undefined) {
      s.setback = len(c.setback, at + " setback");
      if (s.setback < 0) fail(`${at} setback can't be negative.`);
    }
    if (c.mirror === true) s.mirror = true;
    else if (c.mirror !== undefined) delete s.mirror;
  };
  /** Sets, or with "" clears, a name. */
  const named = (s: { name?: string; piece?: string }, k: "name" | "piece", v: unknown) => {
    if (v == null) return;
    const t = String(v).trim().slice(0, 120);
    if (t) s[k] = t;
    else delete s[k];
  };
  const view = (v: unknown, at: string): SliceView => (isView(v) ? v : fail(`${at}: view must be one of ${VIEW_ORDER.join(", ")}.`));
  const point = (p: any, what: string) => {
    if (!p || typeof p !== "object") fail(`${what} needs {x, y}.`);
    return { x: len(p.x, what + ".x"), y: len(p.y, what + ".y") };
  };
  const resolveId = (id: unknown) => {
    if (typeof id !== "string" || !id) fail("A shape id is missing.");
    const s = id as string;
    if (s.startsWith("$")) {
      const real = aliases.get(s.slice(1));
      if (!real) fail(`No shape named ${s} earlier in this batch.`);
      return real!;
    }
    if (!core.byId(s)) fail(`There is no shape with id "${s}". Call get_drawing for the current ids.`);
    return s;
  };
  const resolveIds = (ids: Ids) => {
    if (ids == null) {
      const sel = core.selection();
      if (!sel.length) fail("No ids were given and nothing is selected in the browser.");
      return sel;
    }
    if (!Array.isArray(ids)) fail("ids must be a list of shape ids.");
    return ids.map(resolveId);
  };
  const name = (as: unknown, id: string) => {
    if (typeof as === "string" && as) aliases.set(as.replace(/^\$/, ""), id);
  };
  const add = (s: NewShape, as?: unknown) => {
    const made = core.addShape(s);
    created.push(made.id);
    name(as, made.id);
    return made;
  };
  const dimEnd = (e: any, what: string): DimPt => {
    if (e && typeof e === "object" && "shape" in e) {
      const id = resolveId(e.shape),
        s = core.byId(id)!;
      let key = String(e.anchor ?? "");
      key = ANCHOR_ALIASES[s.t]?.[key] ?? key;
      const p = anchorOf(s, key);
      if (!p) fail(`${what}: ${s.t} has no anchor "${e.anchor}". Rects: c0..c3 (bottom-left, bottom-right, top-right, top-left), m0..m3 (bottom, right, top, left), ctr. Lines: p0, p1, mid. Circles: ctr, q0..q3.`);
      return { x: p!.x, y: p!.y, ref: { id, key } };
    }
    return point(e, what);
  };

  function run(c: Command, i: number) {
    const at = `Command ${i + 1} (${(c as any).op})`;
    switch (c.op) {
      case "add_rect": {
        const w = pos(c.width, at + " width"),
          h = pos(c.height, at + " height");
        let cx: number, cy: number;
        if (c.cx != null || c.cy != null) {
          cx = len(c.cx, at + " cx");
          cy = len(c.cy, at + " cy");
        } else {
          cx = len(c.x ?? 0, at + " x") + w / 2;
          cy = len(c.y ?? 0, at + " y") + h / 2;
        }
        const r: Omit<RectShape, "id"> = { t: "rect", cx, cy, w, h, rot: normAng(Number(c.rotation) || 0), fill: c.fill !== false };
        if (c.name) r.name = String(c.name).slice(0, 120);
        depthOf(r, c, at);
        add(r, c.as);
        return;
      }
      case "add_slice": {
        const w = pos(c.width, at + " width"),
          h = pos(c.height, at + " height");
        const s: Omit<SliceShape, "id"> = { t: "slice", cx: len(c.x, at + " x") + w / 2, cy: len(c.y, at + " y") + h / 2, w, h, view: view(c.view, at) };
        named(s, "name", c.name);
        named(s, "piece", c.piece);
        add(s, c.as);
        return;
      }
      case "add_board": {
        const from = point(c.from, at + " from");
        let to;
        if (c.to) to = point(c.to, at + " to");
        else {
          const L = pos(c.length, at + " length"),
            a = rad(Number(c.angle) || 0);
          to = { x: from.x + Math.cos(a) * L, y: from.y + Math.sin(a) * L };
          if (Math.abs(to.x - from.x) < 1e-12) to.x = from.x;
          if (Math.abs(to.y - from.y) < 1e-12) to.y = from.y;
        }
        if (Math.hypot(to.x - from.x, to.y - from.y) < 1e-6) fail(`${at}: from and to are the same point.`);
        const width = c.width == null ? 1.5 : pos(c.width, at + " width");
        const side = c.side === "center" || c.side === "right" ? c.side : "left";
        const b = makeBoard(from, to, width, side);
        if (c.name) b.name = String(c.name).slice(0, 120);
        add(b, c.as);
        return;
      }
      case "add_line": {
        const a = point(c.from, at + " from"),
          b = point(c.to, at + " to");
        add({ t: "line", x1: a.x, y1: a.y, x2: b.x, y2: b.y }, c.as);
        return;
      }
      case "add_circle": {
        const r = c.r != null ? pos(c.r, at + " r") : pos(c.diameter, at + " diameter (or r)") / 2;
        const made = add({ t: "circle", cx: len(c.cx, at + " cx"), cy: len(c.cy, at + " cy"), r }, c.as);
        depthOf(made as Depth, c, at);
        named(made as { name?: string }, "name", c.name);
        return;
      }
      case "add_dimension": {
        const a = dimEnd(c.a, at + " a"),
          b = dimEnd(c.b, at + " b");
        let mode = c.mode;
        if (mode !== "h" && mode !== "v" && mode !== "aligned") mode = Math.abs(a.y - b.y) < 1e-9 ? "h" : Math.abs(a.x - b.x) < 1e-9 ? "v" : "aligned";
        const off = c.offset != null ? len(c.offset, at + " offset") : units() === "mm" ? 100 / 25.4 : 4;
        add({ t: "dim", a, b, mode, off }, c.as);
        return;
      }
      case "add_text": {
        const text = String(c.text ?? "").trim().slice(0, 200);
        if (!text) fail(`${at}: text is empty.`);
        add({ t: "text", x: len(c.x, at + " x"), y: len(c.y, at + " y"), text, size: c.size != null ? pos(c.size, at + " size") : units() === "mm" ? 50 / 25.4 : 2 }, c.as);
        return;
      }
      case "update": {
        const ids = c.id != null ? [resolveId(c.id)] : resolveIds(undefined);
        if (ids.length !== 1) fail(`${at}: update changes one shape; give its id.`);
        const s = core.byId(ids[0])!;
        update(s, c, at);
        changed.add(s.id);
        return;
      }
      case "move": {
        const list = resolveIds(c.ids).map((id) => core.byId(id)!);
        let dx = optLen(c.dx, at + " dx") ?? 0,
          dy = optLen(c.dy, at + " dy") ?? 0;
        if (c.to) {
          const b = core.docBounds(list)!,
            p = point(c.to, at + " to");
          dx = p.x - b.x0;
          dy = p.y - b.y0;
        }
        for (const s of core.withContents(list)) {
          core.translate(s, dx, dy);
          changed.add(s.id);
        }
        return;
      }
      case "duplicate": {
        const list = resolveIds(c.ids).map((id) => core.byId(id)!);
        const dx = optLen(c.dx, at + " dx") ?? 0,
          dy = optLen(c.dy, at + " dy") ?? 0;
        const copies = core.cloneShapes(core.withContents(list), dx, dy); // the listed shapes come first
        core.doc.shapes.push(...copies);
        copies.forEach((cp, k) => {
          created.push(cp.id);
          if (Array.isArray(c.as)) name(c.as[k], cp.id);
        });
        return;
      }
      case "delete": {
        const ids = new Set(resolveIds(c.ids));
        core.removeIds(ids);
        for (const id of ids) deleted.add(id);
        return;
      }
      case "set_document": {
        if (c.units === "in" || c.units === "mm") core.setUnits(c.units);
        if (typeof c.name === "string" && c.name.trim()) core.setName(c.name.trim());
        core.keepExample();
        return;
      }
      case "clear": {
        for (const s of core.doc.shapes) deleted.add(s.id);
        core.doc.shapes.length = 0;
        core.keepExample();
        return;
      }
      default:
        fail(`${at}: unknown op. Use add_rect, add_board, add_line, add_circle, add_slice, add_dimension, add_text, update, move, duplicate, delete, set_document or clear.`);
    }
  }

  function update(s: Shape, c: Record<string, unknown>, at: string) {
    const has = (k: string) => c[k] !== undefined && c[k] !== null;
    if (s.t === "rect" || s.t === "circle") depthOf(s, c, at);
    switch (s.t) {
      case "slice": {
        // the frame alone: use move to take its contents along
        const x = has("x") ? len(c.x, at + " x") : s.cx - s.w / 2,
          y = has("y") ? len(c.y, at + " y") : s.cy - s.h / 2;
        if (has("view")) s.view = view(c.view, at);
        named(s, "name", c.name);
        named(s, "piece", c.piece);
        if (has("width")) s.w = pos(c.width, at + " width");
        if (has("height")) s.h = pos(c.height, at + " height");
        s.cx = x + s.w / 2;
        s.cy = y + s.h / 2;
        return;
      }
      case "rect": {
        named(s, "name", c.name);
        if (has("fill")) s.fill = !!c.fill;
        // size changes keep the bottom-left corner where it was, like typing in the properties panel
        if (has("width") || has("height")) {
          const before = rectCorners(s)[0];
          if (has("width")) s.w = pos(c.width, at + " width");
          if (has("height")) s.h = pos(c.height, at + " height");
          const after = rectCorners(s)[0];
          s.cx += before.x - after.x;
          s.cy += before.y - after.y;
        }
        if (has("rotation")) s.rot = normAng(Number(c.rotation) || 0);
        if (has("cx")) s.cx = len(c.cx, at + " cx");
        if (has("cy")) s.cy = len(c.cy, at + " cy");
        if (has("x") || has("y")) {
          const c0 = rectCorners(s)[0];
          if (has("x")) s.cx += len(c.x, at + " x") - c0.x;
          if (has("y")) s.cy += len(c.y, at + " y") - c0.y;
        }
        return;
      }
      case "line": {
        if (has("from")) {
          const p = point(c.from, at + " from");
          s.x1 = p.x;
          s.y1 = p.y;
        }
        if (has("to")) {
          const p = point(c.to, at + " to");
          s.x2 = p.x;
          s.y2 = p.y;
        }
        for (const k of ["x1", "y1", "x2", "y2"] as const) if (has(k)) s[k] = len(c[k], at + " " + k);
        if (has("length") || has("angle")) {
          const L0 = Math.hypot(s.x2 - s.x1, s.y2 - s.y1);
          const L = has("length") ? pos(c.length, at + " length") : L0;
          const a = has("angle") ? rad(Number(c.angle) || 0) : Math.atan2(s.y2 - s.y1, s.x2 - s.x1);
          s.x2 = s.x1 + Math.cos(a) * L;
          s.y2 = s.y1 + Math.sin(a) * L;
        }
        return;
      }
      case "circle": {
        named(s, "name", c.name);
        if (has("cx")) s.cx = len(c.cx, at + " cx");
        if (has("cy")) s.cy = len(c.cy, at + " cy");
        if (has("r")) s.r = pos(c.r, at + " r");
        if (has("diameter")) s.r = pos(c.diameter, at + " diameter") / 2;
        return;
      }
      case "text": {
        if (has("text")) {
          const v = String(c.text).trim().slice(0, 200);
          if (!v) fail(`${at}: text is empty.`);
          s.text = v;
        }
        if (has("size")) s.size = pos(c.size, at + " size");
        if (has("x")) s.x = len(c.x, at + " x");
        if (has("y")) s.y = len(c.y, at + " y");
        return;
      }
      case "dim": {
        if (has("offset")) s.off = len(c.offset, at + " offset");
        if (c.mode === "h" || c.mode === "v" || c.mode === "aligned") s.mode = c.mode;
        if (has("a")) s.a = dimEnd(c.a, at + " a");
        if (has("b")) s.b = dimEnd(c.b, at + " b");
        return;
      }
    }
  }

  return { run, aliases, created, changed, deleted };
}

function runBatch(core: EditorCore, params: any) {
  const commands: Command[] = Array.isArray(params?.commands) ? params.commands : [];
  if (!commands.length) fail("No commands were given.");
  if (commands.length > 500) fail("At most 500 commands per batch.");
  core.settle();
  const wasEmpty = core.doc.shapes.length === 0;
  const r = makeRunner(core);
  core.pushUndo();
  try {
    commands.forEach((c, i) => r.run(c, i));
  } catch (err) {
    core.rollback();
    core.afterChange();
    throw err;
  }
  core.afterChange();
  const live = (id: string) => !!core.byId(id);
  const touched = [...r.created, ...r.changed].filter(live);
  core.flash(touched);
  if (params?.select !== false && touched.length) core.setSelection(touched);
  // a fresh drawing should be in view; otherwise leave the user's view alone unless asked
  if (params?.fit || wasEmpty || commands.some((c) => c.op === "clear")) core.zoomFit();
  const parts: string[] = [];
  if (r.created.length) parts.push(`added ${r.created.length}`);
  if (r.changed.size) parts.push(`changed ${r.changed.size}`);
  if (r.deleted.size) parts.push(`removed ${r.deleted.size}`);
  core.note("Claude " + (parts.join(", ") || "made no change"));
  return {
    created: r.created.filter(live),
    names: Object.fromEntries(r.aliases),
    changed: [...r.changed].filter(live),
    deleted: [...r.deleted],
    shapes: touched.map((id) => describe(core, core.byId(id)!)),
    total_shapes: core.doc.shapes.length,
  };
}

/** Answers one request from the MCP. Throws with a message Claude can act on. */
export async function handleRequest(core: EditorCore, method: Method, params: any): Promise<unknown> {
  switch (method) {
    case "get_drawing":
      return drawingInfo(core);
    case "get_model":
      return modelInfo(core, (params as { piece?: string } | undefined)?.piece);
    case "get_selection":
      return selectionInfo(core);
    case "run":
      return runBatch(core, params);
    case "undo":
    case "redo": {
      core.settle();
      const steps = clamp(Math.round(Number(params?.steps) || 1), 1, 50);
      let done = 0;
      for (; done < steps; done++) {
        if (method === "undo" ? !core.canUndo() : !core.canRedo()) break;
        if (method === "undo") core.undo();
        else core.redo();
      }
      core.note(`Claude ${method === "undo" ? "undid" : "redid"} ${done} step${done === 1 ? "" : "s"}`);
      return { [method === "undo" ? "undone" : "redone"]: done, total_shapes: core.doc.shapes.length };
    }
    case "select": {
      const ids: string[] = Array.isArray(params?.ids) ? params.ids : [];
      const missing = ids.filter((id) => !core.byId(id));
      core.setSelection(ids);
      if (params?.zoom) core.zoomTo(ids);
      core.flash(ids);
      return { selected: core.selection(), missing };
    }
    case "view": {
      const ids: string[] | undefined = Array.isArray(params?.ids) ? params.ids : params?.target === "selection" ? core.selection() : undefined;
      if (ids && ids.length) core.zoomTo(ids);
      else core.zoomFit();
      return { ok: true };
    }
    case "render": {
      const url = core.render({
        maxWidth: params?.maxWidth,
        maxHeight: params?.maxHeight,
        labels: !!params?.labels,
        highlight: params?.highlightSelection === false ? [] : core.selection(),
      });
      if (!url) return { empty: true };
      return { png: url.split(",")[1] };
    }
  }
  return fail(`Unknown method ${method}.`);
}
