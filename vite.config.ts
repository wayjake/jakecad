import { reactRouter } from "@react-router/dev/vite";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";
import { cadHub } from "./server/hub.ts";

export default defineConfig({
  plugins: [tailwindcss(), reactRouter(), cadHub()],
  resolve: {
    tsconfigPaths: true,
  },
  // Only the lazily loaded 3D view imports these. Found late, they make Vite re-bundle React and reload the
  // page the first time the view opens.
  optimizeDeps: { include: ["@react-three/drei", "@react-three/fiber", "three", "three/examples/jsm/controls/OrbitControls.js"] },
  // 5173 and 5174 are usually taken by other projects. If 5190 is busy too, Vite picks the next
  // free port and the hub records it in node_modules/.cache/jakecad/hub.json for the MCP server.
  server: { port: 5190 },
  preview: { port: 5190 },
});
