import type { Config } from "@react-router/dev/config";

export default {
  // SPA: the drafting engine is a canvas app that only runs in the browser.
  // The realtime hub for the MCP is a Vite plugin (server/hub.ts), not a route.
  ssr: false,
} satisfies Config;
