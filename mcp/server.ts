/*
 * JakeCAD MCP server: build and inspect the drawing that is open in the browser, live.
 *
 * Runs over stdio (`node mcp/server.ts`, registered in .mcp.json), so nothing here may write to stdout
 * except the MCP transport; logs go to stderr. It holds no drawing: every tool is a request sent over
 * a WebSocket to the hub on the JakeCAD dev server (server/hub.ts), which hands it to the browser tab
 * the user touched last. The tab runs it (app/cad/commands.ts) and answers.
 *
 * Finding the hub, first match wins:
 *   JAKECAD_HUB_URL                      e.g. ws://localhost:5190/__cad
 *   node_modules/.cache/jakecad/hub.json written by the dev server when it starts listening
 *   ws://localhost:5190/__cad            the port in vite.config.ts
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import WebSocket from "ws";
import { z } from "zod";
import { HUB_PATH, type HubMsg, type Method } from "../app/cad/protocol.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const log = (...a: unknown[]) => console.error("[jakecad-mcp]", ...a);

/* ================= the link to the hub ================= */
/** Where the hub might be, best guess first. The recorded file can be stale if the dev server was killed. */
function hubUrls() {
  if (process.env.JAKECAD_HUB_URL) return [process.env.JAKECAD_HUB_URL];
  const out: string[] = [];
  try {
    const rec = JSON.parse(readFileSync(path.join(root, "node_modules/.cache/jakecad/hub.json"), "utf8"));
    if (typeof rec.url === "string") out.push(rec.url);
  } catch {}
  const fallback = `ws://localhost:5190${HUB_PATH}`;
  if (!out.includes(fallback)) out.push(fallback);
  return out;
}

let ws: WebSocket | null = null;
let connecting: Promise<WebSocket> | null = null;
let editors = 0;
let seq = 0;
const waiting = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();

function open(url: string): Promise<WebSocket> {
  return new Promise<WebSocket>((resolve, reject) => {
    const sock = new WebSocket(url + (url.includes("?") ? "&" : "?") + "role=agent");
    const fail = (err: Error & { code?: string }) => reject(new Error(err.code || err.message || "connection failed"));
    sock.once("error", fail);
    sock.once("open", () => {
      sock.off("error", fail);
      resolve(sock);
    });
  });
}

function connect(): Promise<WebSocket> {
  if (ws && ws.readyState === WebSocket.OPEN) return Promise.resolve(ws);
  if (connecting) return connecting;
  connecting = (async () => {
    const tried: string[] = [];
    for (const url of hubUrls()) {
      try {
        const sock = await open(url);
        wire(sock);
        ws = sock;
        log("connected to", url);
        return sock;
      } catch (e) {
        tried.push(`${url} (${(e as Error).message})`);
      }
    }
    throw new Error(`Can't reach the JakeCAD hub at ${tried.join(", ")}. Start the app with \`npm run dev\` in the jakecad folder and open it in a browser.`);
  })().finally(() => {
    connecting = null;
  });
  return connecting;
}

function wire(sock: WebSocket) {
    sock.on("message", (data) => {
      let msg: HubMsg;
      try {
        msg = JSON.parse(String(data));
      } catch {
        return;
      }
      if (msg.type === "peers") editors = msg.editors;
      else if (msg.type === "response") {
        const w = waiting.get(msg.reqId);
        if (!w) return;
        clearTimeout(w.timer);
        waiting.delete(msg.reqId);
        if (msg.ok) w.resolve(msg.result);
        else w.reject(new Error(msg.error));
      }
    });
    sock.on("close", () => {
      if (ws === sock) ws = null;
      for (const [id, w] of waiting) {
        clearTimeout(w.timer);
        w.reject(new Error("The connection to the JakeCAD hub closed. Is the dev server still running?"));
        waiting.delete(id);
      }
    });
  sock.on("error", (err) => log("socket error:", err.message));
}

async function request<T = any>(method: Method, params?: unknown): Promise<T> {
  const sock = await connect();
  const reqId = String(++seq);
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      waiting.delete(reqId);
      reject(new Error("No answer from the browser in time."));
    }, 25000);
    waiting.set(reqId, { resolve: resolve as (v: unknown) => void, reject, timer });
    sock.send(JSON.stringify({ type: "request", reqId, method, params } satisfies HubMsg));
  });
}

/* ================= tool plumbing ================= */
type Content = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };
const ok = (value: unknown, extra: Content[] = []) => ({
  content: [{ type: "text" as const, text: typeof value === "string" ? value : JSON.stringify(value, null, 1) }, ...extra],
});
const err = (e: unknown) => ({ content: [{ type: "text" as const, text: e instanceof Error ? e.message : String(e) }], isError: true });
const guard =
  <A,>(fn: (args: A) => Promise<ReturnType<typeof ok>>) =>
  async (args: A) => {
    try {
      return await fn(args);
    } catch (e) {
      return err(e);
    }
  };

/* ================= schemas ================= */
const Len = z
  .union([z.number(), z.string()])
  .describe('A length. A number is in the drawing\'s units (see get_drawing); a string may carry its own: "3 1/2", "3\' 2\\"", "900mm".');
const Point = z.object({ x: Len, y: Len });
const Id = z.string().describe('A shape id from get_drawing, or "$name" for a shape named with `as` earlier in the same build batch.');
const Ids = z.array(Id).optional().describe("Shape ids. Leave out to use whatever is selected in the browser.");
const As = z.string().optional().describe('Name the new shape so later commands in the same batch can refer to it as "$name".');
const Anchor = z.object({
  shape: Id,
  anchor: z
    .string()
    .describe(
      "Where on the shape. Rect: bottom-left, bottom-right, top-right, top-left, bottom, right, top, left, center (or c0..c3, m0..m3, ctr). Line: start, end, middle. Circle: center, right, top, left, bottom.",
    ),
});
const DimEnd = z.union([Anchor, Point]).describe("A point {x, y}, or an anchor on a shape {shape, anchor}; an anchored end follows the shape when it moves.");

const View = z
  .enum(["top", "bottom", "north", "east", "south", "west"])
  .describe(
    "The side of the piece the slice looks at. South is the front. On paper, right is: south/top/bottom → east, north → west, east → north (the back), west → south (the front). Up is the piece's up; in top it is north, in bottom south.",
  );
const DepthFields = {
  depth: Len.nullable().optional().describe("3D: how far the part runs into the sheet. Only needed when no other slice shows it. On a circle inside a part, no depth means a hole. null clears it."),
  setback: Len.nullable().optional().describe("3D: from the near face of the whole piece to the near face of this part. null clears it."),
  mirror: z.boolean().optional().describe("3D: with depth, also put a copy the same distance in from the far side, e.g. front and back aprons."),
};

const commands = {
  add_rect: z.object({
    op: z.literal("add_rect"),
    x: Len.optional().describe("Left edge (bottom-left corner X). Default 0."),
    y: Len.optional().describe("Bottom edge (bottom-left corner Y). Default 0."),
    cx: Len.optional().describe("Center X, instead of x."),
    cy: Len.optional().describe("Center Y, instead of y."),
    width: Len,
    height: Len,
    rotation: z.number().optional().describe("Tilt in degrees about the center, counter-clockwise."),
    name: z.string().optional().describe('Part name for the cut list, e.g. "Leg".'),
    fill: z.boolean().optional().describe("Shade as wood (default true)."),
    ...DepthFields,
    as: As,
  }),
  add_board: z.object({
    op: z.literal("add_board"),
    from: Point.describe("Start of the board's edge."),
    to: Point.optional().describe("End of the board's edge. Or give length and angle."),
    length: Len.optional(),
    angle: z.number().optional().describe("Degrees, counter-clockwise from +X. Default 0."),
    width: Len.optional().describe("Board width (thickness as drawn). Default 1 1/2 in, a 2× on edge."),
    side: z.enum(["left", "center", "right"]).optional().describe("Which side of the from→to line the body sits on. Default left (above a left-to-right line)."),
    name: z.string().optional(),
    as: As,
  }),
  add_line: z.object({ op: z.literal("add_line"), from: Point, to: Point, as: As }),
  add_circle: z.object({
    op: z.literal("add_circle"),
    cx: Len,
    cy: Len,
    r: Len.optional(),
    diameter: Len.optional().describe("Instead of r."),
    name: z.string().optional().describe('For a round part, e.g. "Caster".'),
    ...DepthFields,
    as: As,
  }),
  add_slice: z.object({
    op: z.literal("add_slice"),
    view: View,
    x: Len.describe("Left edge of the frame."),
    y: Len.describe("Bottom edge of the frame."),
    width: Len,
    height: Len,
    name: z.string().optional().describe('What the view is for, e.g. "Frame plan". A piece can have several slices from the same side: a plan of the top and one of the frame, a section, a detail.'),
    piece: z.string().optional().describe("Which build it belongs to, when the sheet holds more than one. Slices with the same piece name make one 3D model."),
    as: As,
  }),
  add_dimension: z.object({
    op: z.literal("add_dimension"),
    a: DimEnd,
    b: DimEnd,
    mode: z.enum(["h", "v", "aligned"]).optional().describe("h measures across (X), v up and down (Y), aligned point to point. Default from the points."),
    offset: Len.optional().describe("How far the dimension line sits from point a: for h, + is above; for v, + is to the right. Default 4 in / 100 mm."),
    as: As,
  }),
  add_text: z.object({
    op: z.literal("add_text"),
    x: Len,
    y: Len.describe("Baseline of the text."),
    text: z.string(),
    size: Len.optional().describe("Letter height. Default 2 in / 50 mm."),
    as: As,
  }),
  update: z.object({
    op: z.literal("update"),
    id: Id.optional().describe("Leave out to change the one shape selected in the browser."),
    name: z.string().optional().describe("rect, circle, slice"),
    piece: z.string().optional().describe("slice"),
    width: Len.optional().describe("rect; keeps the bottom-left corner"),
    height: Len.optional().describe("rect; keeps the bottom-left corner"),
    x: Len.optional().describe("rect: left edge; text: x"),
    y: Len.optional().describe("rect: bottom edge; text: baseline"),
    cx: Len.optional().describe("rect, circle"),
    cy: Len.optional().describe("rect, circle"),
    rotation: z.number().optional().describe("rect, degrees"),
    fill: z.boolean().optional().describe("rect"),
    from: Point.optional().describe("line start"),
    to: Point.optional().describe("line end"),
    length: Len.optional().describe("line; keeps the start"),
    angle: z.number().optional().describe("line, degrees; keeps the start"),
    r: Len.optional().describe("circle"),
    diameter: Len.optional().describe("circle"),
    text: z.string().optional().describe("text"),
    size: Len.optional().describe("text letter height"),
    offset: Len.optional().describe("dimension"),
    mode: z.enum(["h", "v", "aligned"]).optional().describe("dimension"),
    a: DimEnd.optional().describe("dimension"),
    b: DimEnd.optional().describe("dimension"),
    view: View.optional().describe("slice"),
    ...DepthFields,
  }),
  move: z.object({
    op: z.literal("move"),
    ids: Ids,
    dx: Len.optional(),
    dy: Len.optional(),
    to: Point.optional().describe("Instead of dx/dy: where the bottom-left of the shapes' combined bounds should land."),
  }),
  duplicate: z.object({
    op: z.literal("duplicate"),
    ids: Ids,
    dx: Len.optional(),
    dy: Len.optional(),
    as: z.array(z.string()).optional().describe("Names for the copies, in the same order as ids."),
  }),
  delete: z.object({ op: z.literal("delete"), ids: Ids }),
  set_document: z.object({
    op: z.literal("set_document"),
    name: z.string().optional(),
    units: z.enum(["in", "mm"]).optional().describe("Display and input units. Shapes keep their real size."),
  }),
  clear: z.object({ op: z.literal("clear") }),
};
const Command = z.discriminatedUnion("op", Object.values(commands) as unknown as [typeof commands.add_rect, typeof commands.clear]);

/* ================= the server ================= */
const server = new McpServer(
  { name: "jakecad", version: "1.0.0" },
  {
    instructions:
      "JakeCAD is a 2D drafting app for woodworking plans, open in the user's browser. These tools act on that live drawing: changes appear on screen at once, " +
      "and get_selection tells you what the user has clicked. Read get_drawing first for units and ids. Build several parts in one `build` call; " +
      "use render_drawing to look at the result. " +
      "For 3D, draw each view of the piece apart on the sheet and frame each with add_slice; a part needs the same name and matching size in two views to be placed. Views are lined up by the parts they share, so a view can show just some of the piece. A closed outline of lines with a label inside is a part too, e.g. a notched shelf. Check with get_model. The user can undo anything you do with Ctrl/⌘ Z.",
  },
);

async function runCommands(cmds: unknown[], opts: { fit?: boolean; select?: boolean } = {}) {
  const r = await request("run", { commands: cmds, ...opts });
  return ok(r);
}

server.registerTool(
  "get_drawing",
  {
    title: "Get the drawing",
    description: "The whole drawing open in the browser: name, units, every shape with its id and geometry, what is selected and hovered, and a cut list of the parts.",
    inputSchema: {},
    annotations: { readOnlyHint: true },
  },
  guard(async () => ok(await request("get_drawing"))),
);

server.registerTool(
  "get_model",
  {
    title: "Get the 3D model",
    description:
      "The solid parts worked out from the slices: each part's size and position in X, Y, Z, the shapes it came from, and what is missing or doesn't agree between views. Use it after drawing slices to check the piece fits together.",
    inputSchema: { piece: z.string().optional().describe("Only this piece, when the sheet holds several.") },
    annotations: { readOnlyHint: true },
  },
  guard(async ({ piece }) => ok(await request("get_model", { piece }))),
);

server.registerTool(
  "get_selection",
  {
    title: "Get the selection",
    description:
      'What the user has selected in the browser right now (and what the pointer is over). Use it when they say "this", "these" or "the selected part". Tools that take ids act on the selection when ids are left out.',
    inputSchema: {},
    annotations: { readOnlyHint: true },
  },
  guard(async () => ok(await request("get_selection"))),
);

server.registerTool(
  "build",
  {
    title: "Build: run drawing commands",
    description:
      "Run a list of drawing commands as one step (one undo, all or nothing). Use it to build a model: add rects (parts), boards, lines, circles, dimensions and labels, " +
      'and update, move, duplicate or delete shapes. Name new shapes with `as` and refer to them later in the batch as "$name", e.g. dimension the width of "$top" ' +
      'with {op: "add_dimension", a: {shape: "$top", anchor: "top-left"}, b: {shape: "$top", anchor: "top-right"}, offset: 4}. ' +
      "Returns the new ids and the geometry of everything added or changed. What it touches is selected and flashes in the browser.",
    inputSchema: {
      commands: z.array(Command).min(1).max(500),
      fit: z.boolean().optional().describe("Zoom the browser to show the whole drawing afterwards. Happens anyway when the sheet was empty."),
      select: z.boolean().optional().describe("Select what was added or changed (default true)."),
    },
  },
  guard(async ({ commands: cmds, fit, select }) => runCommands(cmds, { fit, select })),
);

/* One tool per command, for single edits. Same schema as inside `build`, without `op`. */
const single: Record<keyof typeof commands, { title: string; description: string }> = {
  add_rect: { title: "Add a part (rectangle)", description: "Add a rectangle: a part seen face-on or edge-on. x, y is its bottom-left corner." },
  add_board: { title: "Add a board", description: "Add a fixed-width plank along a line, at any angle, e.g. a brace. Give from/to, or from + length + angle." },
  add_line: { title: "Add a line", description: "Add a straight line, e.g. the floor or a center line." },
  add_circle: { title: "Add a circle", description: "Add a circle, e.g. a hole, dowel or caster." },
  add_slice: {
    title: "Add a slice",
    description: "Frame one view of a piece (front, side, top…). Parts inside it become that view; the slices of a piece together make the 3D model, see get_model.",
  },
  add_dimension: { title: "Add a dimension", description: "Add a dimension that stays on the drawing. Anchor its ends to shapes so it updates when they change." },
  add_text: { title: "Add a label", description: "Add a text label." },
  update: { title: "Change a shape", description: "Change one shape's size, position, rotation, name or text. Leave out id to change the selected shape." },
  move: { title: "Move shapes", description: "Move shapes by dx/dy, or so their bottom-left lands at `to`. Leave out ids to move the selection." },
  duplicate: { title: "Duplicate shapes", description: "Copy shapes, offset by dx/dy. Dimensions between copied shapes are copied with them." },
  delete: { title: "Delete shapes", description: "Delete shapes. Leave out ids to delete the selection. Dimensions measuring only deleted parts go too." },
  set_document: { title: "Rename / change units", description: "Rename the drawing, or switch it between inches and millimetres." },
  clear: { title: "Clear the sheet", description: "Delete everything on the sheet. The user can undo it." },
};
for (const [op, meta] of Object.entries(single) as [keyof typeof commands, (typeof single)[keyof typeof commands]][]) {
  const shape = { ...commands[op].shape } as Record<string, z.ZodType>;
  delete shape.op;
  server.registerTool(
    op === "update" ? "update_shape" : op === "move" ? "move_shapes" : op === "duplicate" ? "duplicate_shapes" : op === "delete" ? "delete_shapes" : op === "clear" ? "clear_drawing" : op,
    {
      title: meta.title,
      description: meta.description,
      inputSchema: shape,
      annotations: op === "clear" || op === "delete" ? { destructiveHint: true } : undefined,
    },
    guard(async (args: Record<string, unknown>) => runCommands([{ ...args, op }])),
  );
}

server.registerTool(
  "select_shapes",
  {
    title: "Select shapes in the browser",
    description: "Select (highlight) shapes in the browser so the user can see which ones you mean. Pass [] to clear the selection.",
    inputSchema: { ids: z.array(z.string()), zoom: z.boolean().optional().describe("Also zoom the browser to them.") },
  },
  guard(async (args) => ok(await request("select", args))),
);

server.registerTool(
  "undo",
  {
    title: "Undo",
    description: "Undo the last change(s) in the browser, whoever made them. A whole build batch is one step.",
    inputSchema: { steps: z.number().int().min(1).max(50).optional() },
  },
  guard(async (args) => ok(await request("undo", args))),
);

server.registerTool(
  "redo",
  {
    title: "Redo",
    description: "Redo what undo took back.",
    inputSchema: { steps: z.number().int().min(1).max(50).optional() },
  },
  guard(async (args) => ok(await request("redo", args))),
);

server.registerTool(
  "zoom",
  {
    title: "Zoom the browser view",
    description: "Zoom the browser to the whole drawing, the selection, or given shapes.",
    inputSchema: { target: z.enum(["all", "selection"]).optional(), ids: z.array(z.string()).optional() },
  },
  guard(async (args) => ok(await request("view", args))),
);

server.registerTool(
  "render_drawing",
  {
    title: "Look at the drawing",
    description:
      "A PNG of the whole drawing on a white sheet, with the current selection outlined in orange. With labels, each shape's id is printed on it. Use it to check your work.",
    inputSchema: {
      labels: z.boolean().optional().describe("Print each shape's id on it."),
      highlightSelection: z.boolean().optional().describe("Outline the selection (default true)."),
      maxWidth: z.number().int().min(200).max(2400).optional(),
      maxHeight: z.number().int().min(200).max(2400).optional(),
    },
    annotations: { readOnlyHint: true },
  },
  guard(async (args) => {
    const r = await request<{ png?: string; empty?: boolean }>("render", args);
    if (!r.png) return ok("The sheet is empty.");
    return ok(`Rendered the drawing${editors > 1 ? " (from the tab used last)" : ""}.`, [{ type: "image", data: r.png, mimeType: "image/png" }]);
  }),
);

await server.connect(new StdioServerTransport());
log("ready; hub at", hubUrls().join(" or "));
