import { resolve } from "node:path";
import { defineConfig, externalizeDepsPlugin } from "electron-vite";
import react from "@vitejs/plugin-react";

// A separate, launchable Phase 0 app. The old build entry is untouched.
export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    build: {
      outDir: "out-v4/main",
      rollupOptions: {
        input: { index: resolve("src/v4/app/main.ts"), "desktop-main": resolve("src/v4/app/desktop-main.ts"), worker: resolve("src/v4/app/worker.ts") },
        external: ["node:sqlite"],
      },
    },
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    build: {
      outDir: "out-v4/preload",
      rollupOptions: { input: { index: resolve("src/v4/app/preload.ts") } },
    },
  },
  renderer: {
    root: resolve("src/v4/ui"),
    plugins: [react()],
    build: {
      outDir: resolve("out-v4/renderer"),
      rollupOptions: { input: resolve("src/v4/ui/index.html") },
    },
  },
});
