/* The drawing as data. All lengths are stored in inches; Y points up. */

export type Units = "in" | "mm";
export type Pt = { x: number; y: number };
export type Ref = { id: string; key: string };
/** A dimension end. With a ref it follows that anchor of that shape; without, it stays at x, y. */
export type DimPt = { x: number; y: number; ref?: Ref };

export type LineShape = { id: string; t: "line"; x1: number; y1: number; x2: number; y2: number };
export type RectShape = {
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
export type CircleShape = { id: string; t: "circle"; cx: number; cy: number; r: number };
export type DimShape = { id: string; t: "dim"; a: DimPt; b: DimPt; mode: "h" | "v" | "aligned"; off: number };
export type TextShape = { id: string; t: "text"; x: number; y: number; text: string; size: number };

export type Shape = LineShape | RectShape | CircleShape | DimShape | TextShape;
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

export type Tool = "select" | "pan" | "line" | "rect" | "board" | "circle" | "offset" | "dim" | "measure" | "text";
export type BoardSide = "left" | "center" | "right";
