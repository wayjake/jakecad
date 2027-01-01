/* The drawing as data. All lengths are stored in inches; Y points up. */

export type Units = "in" | "mm";
export type Pt = { x: number; y: number };
export type Ref = { id: string; key: string };
/** A dimension end. With a ref it follows that anchor of that shape; without, it stays at x, y. */
export type DimPt = { x: number; y: number; ref?: Ref };

export type LineShape = { id: string; t: "line"; x1: number; y1: number; x2: number; y2: number };
/** How a part continues into the sheet, for the 3D model. Unset when another view shows it. */
export type Depth = {
  depth?: number;
  /** Distance from the near face of the whole piece to the near face of this part. */
  setback?: number;
  /** Also place a copy the same distance in from the far side. */
  mirror?: boolean;
};
export type RectShape = Depth & {
  id: string;
  t: "rect";
  cx: number;
  cy: number;
  w: number;
  h: number;
  rot: number;
  fill: boolean;
  name?: string;
};
export type CircleShape = Depth & { id: string; t: "circle"; cx: number; cy: number; r: number; name?: string };
export type DimShape = { id: string; t: "dim"; a: DimPt; b: DimPt; mode: "h" | "v" | "aligned"; off: number };
export type TextShape = { id: string; t: "text"; x: number; y: number; text: string; size: number };

/** Which side of the piece a slice looks at. South is the front. */
export type SliceView = "top" | "bottom" | "north" | "east" | "south" | "west";
/** A frame on the sheet: everything drawn inside it is one view of a piece. */
export type SliceShape = {
  id: string;
  t: "slice";
  cx: number;
  cy: number;
  w: number;
  h: number;
  view: SliceView;
  /** What this view is for, e.g. "Frame plan". A piece can have several views from the same side. */
  name?: string;
  /** Which piece it shows, when the sheet holds more than one. */
  piece?: string;
};

export type Shape = LineShape | RectShape | CircleShape | DimShape | TextShape | SliceShape;
export type ShapeType = Shape["t"];

type DistributiveOmit<T, K extends keyof any> = T extends unknown ? Omit<T, K> : never;
export type NewShape = DistributiveOmit<Shape, "id">;

export type Doc = {
  name: string;
  units: Units;
  shapes: Shape[];
  example: boolean;
  rev?: string;
  savedAt?: number;
};

export type Tool = "select" | "pan" | "line" | "rect" | "board" | "circle" | "offset" | "dim" | "measure" | "text" | "slice";
/** The sheet alone, the sheet with the 3D model beside it, or the model alone. */
export type Layout = "sheet" | "split" | "model";
export type BoardSide = "left" | "center" | "right";
