import { defineConfig } from "vite";
import { resolve } from "node:path";

export default defineConfig({
  // The standalone CLI cannot rely on the desktop app or an ancestor node_modules.
  ssr: { noExternal: ["zod", "three"] },
  build: {
    ssr: resolve("src/v4/mcp/cli.ts"),
    outDir: resolve("out-v4/mcp"),
    emptyOutDir: true,
    target: "node22",
    rollupOptions: { external: ["node:sqlite"], output: { format: "cjs", entryFileNames: "entry.cjs" } },
  },
});
