import { defineWebConfig } from "./vite-config.js";

// Built into dist (packages/web/dist), which the server (packages/server/src/server.ts) serves.
export default defineWebConfig({ root: import.meta.dirname, outDir: "dist" });
