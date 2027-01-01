/*
 * The six orientations a slice can show, and how each one's paper axes map onto the piece itself.
 *
 * World axes: X runs west to east, Y south to north, Z up. A slice named "south" is what you see standing
 * on the south side looking north, so for furniture south is the front.
 *   u  the world direction that runs to the right on the paper
 *   v  the world direction that runs up the paper
 *   n  the direction out of the paper, towards the viewer (u × v)
 */
import type { Shape, SliceView } from "./types.ts";

/** A signed world axis: 0 = X, 1 = Y, 2 = Z. */
export type Dir = { axis: 0 | 1 | 2; sign: 1 | -1 };
export type ViewDef = { label: string; short: string; also: string; u: Dir; v: Dir; n: Dir };

const d = (axis: 0 | 1 | 2, sign: 1 | -1): Dir => ({ axis, sign });

export const VIEWS: Record<SliceView, ViewDef> = {
  south: { label: "South", short: "S", also: "front", u: d(0, 1), v: d(2, 1), n: d(1, -1) },
  east: { label: "East", short: "E", also: "right side", u: d(1, 1), v: d(2, 1), n: d(0, 1) },
  north: { label: "North", short: "N", also: "back", u: d(0, -1), v: d(2, 1), n: d(1, 1) },
  west: { label: "West", short: "W", also: "left side", u: d(1, -1), v: d(2, 1), n: d(0, -1) },
  top: { label: "Top", short: "Top", also: "from above", u: d(0, 1), v: d(1, 1), n: d(2, 1) },
  // the front stays at the top of the paper, as if the piece were tipped onto its back
  bottom: { label: "Bottom", short: "Bottom", also: "from below", u: d(0, 1), v: d(1, -1), n: d(2, -1) },
};
export const VIEW_ORDER: SliceView[] = ["top", "bottom", "north", "east", "south", "west"];
export const isView = (v: unknown): v is SliceView => typeof v === "string" && Object.hasOwn(VIEWS, v);

/** `want` if no slice of this piece shows it yet, otherwise the most useful orientation still missing. */
export function freeView(shapes: Shape[], piece = "", want?: SliceView): SliceView {
  const used = new Set(shapes.flatMap((s) => (s.t === "slice" && (s.piece || "") === piece ? [s.view] : [])));
  if (want && !used.has(want)) return want;
  return (["south", "east", "top", "north", "west", "bottom"] as const).find((v) => !used.has(v)) ?? want ?? "south";
}
