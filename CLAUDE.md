# JakeCAD

A 2D drafting tool for woodworking plans (lines, rectangles, boards, circles, dimensions, labels on a snapping grid), plus an MCP server that lets Claude build and inspect the drawing live in the browser. Ported from the "Workbench CAD" Claude artifact.

React Router v8 in SPA mode (`ssr: false`), Tailwind v4, no database. Node ≥ 24 (the MCP runs `.ts` directly with Node's type stripping).

## Running

- `npm run dev` serves the app on **port 5190** (5173/5174 are usually taken by other projects) and starts the realtime hub with it.
- The MCP server is registered in `.mcp.json` as `jakecad` (`node mcp/server.ts`). Claude Code starts it; it needs the dev server running and a browser tab open.
- `npm run typecheck` is the check. There are no tests.

## How the pieces fit

```
browser tab (owns the drawing)  ⇄  hub (Vite plugin, /__cad)  ⇄  MCP server (stdio, one per Claude session)
```

- **The browser owns the model.** MCP requests are forwarded by the hub to the tab the user touched last, run there by `app/cad/commands.ts` against the editor's `core`, and answered. So Claude's edits go through the same undo history, dimension sync and autosave as hand edits, and the hub keeps no state.
- `server/hub.ts` attaches a `ws` server to the Vite dev/preview HTTP server and writes its URL to `node_modules/.cache/jakecad/hub.json` so the MCP can find it if the port moved. Upgrades from non-localhost origins are refused.
- `app/cad/protocol.ts` defines the messages. Files the MCP or hub import must use explicit `.ts` import extensions and no `~/` alias (Node and the Vite config load them directly).

## Code map

- `app/cad/editor.ts`: the drafting engine, ported nearly verbatim from the artifact. Framework-free; draws to the canvas and keeps the fast-changing state (camera, pointer, gesture). React reads it through `getUI()` (cached snapshot, `subscribe`) and `getReadout()` (pointer readout, its own channel so mouse moves don't re-render the chrome). Chrome-facing functions in the original (`renderInspector`, `updateHint`, …) are now `emit()`.
- `app/cad/geometry.ts`, `units.ts`, `types.ts`: pure model code. Lengths are stored in inches, Y up.
- `app/cad/views.ts`, `app/cad/model.ts`, `app/components/ModelCanvas.tsx`: slices and 3D. A `slice` shape frames one view of a piece (top, bottom, N/E/S/W; south is the front). Its `piece` says which build it belongs to (several fit on one sheet) and its `name` what the view is for, since a piece can have several from the same side (top, frame plan, section, detail). `buildModel()` is pure and solves each piece separately: it lines the views up by the same-named parts they share, falling back to outer bounds, and pairs parts by name and matching size into solids; a closed outline of lines is a part named by the label inside it; a part seen from one direction only uses its `depth`/`setback`/`mirror` or is marked `guessed`. `ModelCanvas.tsx` draws the solids with React Three Fiber (dimension labels in `ModelDims.tsx`) and is loaded only when the 3D view opens.
- `app/cad/commands.ts`: what the MCP can do (`get_drawing`, `get_selection`, `get_model`, `run` batches, undo/redo, select, view, render).
- `app/cad/link.ts`: the browser's WebSocket client.
- `app/components/*`: the chrome (header, tool rail, inspector, overlays, status bar). Canvas colors come from the `@theme` tokens in `app/app.css`; keep them literal hex because `readColors()` parses them.
- `mcp/server.ts`: the MCP tools. `build` takes a list of commands; the single-shape tools (`add_rect`, `update_shape`, …) are generated from the same zod schemas.

The drawing and preferences live in the browser's localStorage (`jakecad:doc:v1`, `jakecad:prefs:v1`); File › Save writes a `.json`.
