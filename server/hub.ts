/*
 * The realtime hub: a WebSocket endpoint on the Vite dev (and preview) server at /__cad.
 *
 * Browser tabs connect as editors; MCP servers connect as agents. An agent's request goes to the editor
 * the user touched last, and the answer comes back to that agent. The hub holds no drawing itself.
 * Living on the dev server means it runs whenever the app does, and several Claude sessions can share it.
 *
 * On listen it writes the URL to node_modules/.cache/jakecad/hub.json, so the MCP server can find it
 * when Vite had to pick another port. (node_modules is not synced by Syncthing, so the file stays local.)
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import type { Duplex } from "node:stream";
import type { Plugin } from "vite";
import { WebSocketServer, type WebSocket } from "ws";
import { HUB_PATH, type HubMsg } from "../app/cad/protocol.ts";

const REQUEST_TIMEOUT_MS = 20000;

type Peer = { ws: WebSocket; role: "editor" | "agent"; focusedAt: number };

export function createHub() {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 32 * 1024 * 1024 });
  const peers = new Set<Peer>();
  const pending = new Map<string, { agent: Peer; editor: Peer; timer: NodeJS.Timeout }>();
  let seq = 0;

  const send = (p: Peer, msg: HubMsg) => {
    if (p.ws.readyState === p.ws.OPEN) p.ws.send(JSON.stringify(msg));
  };
  const broadcastPeers = () => {
    let editors = 0,
      agents = 0;
    for (const p of peers) p.role === "editor" ? editors++ : agents++;
    for (const p of peers) send(p, { type: "peers", editors, agents });
  };
  const activeEditor = () => {
    let best: Peer | null = null;
    for (const p of peers) if (p.role === "editor" && (!best || p.focusedAt > best.focusedAt)) best = p;
    return best;
  };

  function onMessage(peer: Peer, raw: string) {
    let msg: HubMsg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (peer.role === "editor") {
      if (msg.type === "focus") peer.focusedAt = Date.now();
      else if (msg.type === "response") {
        const p = pending.get(msg.reqId);
        if (!p || p.editor !== peer) return;
        clearTimeout(p.timer);
        pending.delete(msg.reqId);
        const [, agentReqId] = msg.reqId.split("|");
        send(p.agent, { ...msg, reqId: agentReqId });
      }
      return;
    }
    if (msg.type !== "request") return;
    const editor = activeEditor();
    if (!editor) {
      send(peer, {
        type: "response",
        reqId: msg.reqId,
        ok: false,
        error: "No JakeCAD tab is open. Open the app in a browser (npm run dev, then the URL it prints) and try again.",
      });
      return;
    }
    // the hub's own id keeps two agents' request ids apart
    const hubId = ++seq + "|" + msg.reqId;
    const timer = setTimeout(() => {
      pending.delete(hubId);
      send(peer, { type: "response", reqId: msg.reqId, ok: false, error: "The browser tab did not answer in time. Is it still open?" });
    }, REQUEST_TIMEOUT_MS);
    pending.set(hubId, { agent: peer, editor, timer });
    send(editor, { ...msg, reqId: hubId });
  }

  function onClose(peer: Peer) {
    peers.delete(peer);
    for (const [id, p] of pending) {
      if (p.editor !== peer && p.agent !== peer) continue;
      clearTimeout(p.timer);
      pending.delete(id);
      if (p.editor === peer) send(p.agent, { type: "response", reqId: id.split("|")[1], ok: false, error: "The browser tab closed before it answered." });
    }
    broadcastPeers();
  }

  /** Only local pages may connect: a browser on another site must not drive the drawing. */
  function allowed(req: IncomingMessage) {
    const origin = req.headers.origin;
    if (!origin) return true; // the MCP server (Node) sends none
    try {
      const host = new URL(origin).hostname;
      return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1";
    } catch {
      return false;
    }
  }

  function handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    const url = new URL(req.url || "/", "http://localhost");
    if (url.pathname !== HUB_PATH) return false;
    if (!allowed(req)) {
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return true;
    }
    const role = url.searchParams.get("role") === "agent" ? "agent" : "editor";
    wss.handleUpgrade(req, socket, head, (ws) => {
      const peer: Peer = { ws, role, focusedAt: role === "editor" ? Date.now() : 0 };
      peers.add(peer);
      ws.on("message", (data) => onMessage(peer, String(data)));
      ws.on("close", () => onClose(peer));
      ws.on("error", () => ws.close());
      broadcastPeers();
    });
    return true;
  }

  function attach(server: Server, root: string, label: string) {
    server.on("upgrade", (req, socket, head) => {
      handleUpgrade(req, socket, head);
    });
    const file = path.join(root, "node_modules/.cache/jakecad/hub.json");
    let url = "";
    const record = () => {
      const addr = server.address() as AddressInfo | null;
      if (!addr || typeof addr === "string") return;
      url = `ws://localhost:${addr.port}${HUB_PATH}`;
      try {
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, JSON.stringify({ url, pid: process.pid, mode: label, at: new Date().toISOString() }, null, 2));
      } catch {}
    };
    // Short-lived servers (react-router build starts one) must not leave a dead URL behind.
    // A killed dev server can't clean up, so the MCP also falls back to the default port.
    server.once("close", () => {
      try {
        if (url && JSON.parse(readFileSync(file, "utf8")).url === url) rmSync(file);
      } catch {}
    });
    if (server.listening) record();
    else server.once("listening", record);
  }

  return { attach };
}

export function cadHub(): Plugin {
  const hub = createHub();
  return {
    name: "jakecad-hub",
    configureServer(server) {
      if (server.httpServer) hub.attach(server.httpServer as Server, server.config.root, "dev");
    },
    configurePreviewServer(server) {
      hub.attach(server.httpServer as Server, server.config.root, "preview");
    },
  };
}
