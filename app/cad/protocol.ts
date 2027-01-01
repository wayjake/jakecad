/*
 * Messages on the realtime link. Three parties:
 *
 *   browser tab (role=editor) <-> hub (Vite dev server, server/hub.ts) <-> MCP server (role=agent, mcp/server.ts)
 *
 * The browser owns the drawing. The MCP sends requests; the hub forwards each one to the tab the user
 * touched last and sends the answer back. The hub keeps no drawing of its own.
 */

export const HUB_PATH = "/__cad";

export type Method = "get_drawing" | "get_selection" | "run" | "undo" | "redo" | "select" | "render" | "view" | "get_model";

/** agent -> hub -> editor */
export type RequestMsg = { type: "request"; reqId: string; method: Method; params?: unknown };
/** editor -> hub -> agent */
export type ResponseMsg = { type: "response"; reqId: string; ok: true; result: unknown } | { type: "response"; reqId: string; ok: false; error: string };
/** editor -> hub: this tab is the one the user is looking at */
export type FocusMsg = { type: "focus" };
/** hub -> everyone: who is connected */
export type PeersMsg = { type: "peers"; editors: number; agents: number };

export type HubMsg = RequestMsg | ResponseMsg | FocusMsg | PeersMsg;
