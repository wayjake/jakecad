/*
 * The browser end of the realtime link (see protocol.ts). Connects to the hub on the dev server,
 * answers the MCP's requests by running them against this tab's editor, and tells the hub when this
 * tab is the one in front, so Claude's changes land where the user is looking.
 */
import { handleRequest } from "./commands.ts";
import type { Editor } from "./editor.ts";
import { HUB_PATH, type HubMsg } from "./protocol.ts";

export function connectLink(editor: Editor) {
  let ws: WebSocket | null = null;
  let closed = false,
    retry = 0,
    timer = 0;

  const send = (msg: HubMsg) => {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  };
  const focus = () => {
    if (document.visibilityState === "visible") send({ type: "focus" });
  };

  function open() {
    if (closed) return;
    editor.setLink({ status: "connecting", agents: 0 });
    const url = (location.protocol === "https:" ? "wss://" : "ws://") + location.host + HUB_PATH + "?role=editor";
    const sock = new WebSocket(url);
    ws = sock;
    sock.onopen = () => {
      retry = 0;
      editor.setLink({ status: "live", agents: 0 });
      if (document.hasFocus()) focus();
    };
    sock.onmessage = async (ev) => {
      let msg: HubMsg;
      try {
        msg = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      if (msg.type === "peers") editor.setLink({ status: "live", agents: msg.agents });
      else if (msg.type === "request") {
        try {
          const result = await handleRequest(editor.core, msg.method, msg.params);
          send({ type: "response", reqId: msg.reqId, ok: true, result });
        } catch (err) {
          send({ type: "response", reqId: msg.reqId, ok: false, error: err instanceof Error ? err.message : String(err) });
        }
      }
    };
    sock.onclose = () => {
      if (ws !== sock) return;
      ws = null;
      editor.setLink({ status: "off", agents: 0 });
      if (closed) return;
      // no hub (a static build, or the dev server is down): keep trying, slowly
      timer = window.setTimeout(open, Math.min(10000, 500 * 2 ** retry++));
    };
  }

  window.addEventListener("focus", focus);
  window.addEventListener("pointerdown", focus, true);
  document.addEventListener("visibilitychange", focus);
  open();

  return () => {
    closed = true;
    clearTimeout(timer);
    window.removeEventListener("focus", focus);
    window.removeEventListener("pointerdown", focus, true);
    document.removeEventListener("visibilitychange", focus);
    ws?.close();
  };
}
