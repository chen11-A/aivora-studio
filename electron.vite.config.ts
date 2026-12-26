import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { defineConfig, externalizeDepsPlugin } from "electron-vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

const version: string = JSON.parse(readFileSync(resolve("package.json"), "utf8")).version;
const commit = process.env.AIVORA_BUILD_COMMIT ?? "";
const identity = {
  version, commit, platform: process.platform, arch: process.arch,
  channel: /^[0-9a-f]{40}$/.test(commit) && process.env.AIVORA_BUILD_CHANNEL === "internal-rc"
    ? "internal-rc" : "development",
};

export default defineConfig({
  main: {
    define: { __AIVORA_PACKAGE_VERSION__: JSON.stringify(version) },
    plugins: [externalizeDepsPlugin()],
    resolve: {
      alias: {
        "@shared": resolve("src/shared"),
        "@main": resolve("src/main"),
      },
    },
    build: {
      rollupOptions: {
        external: ["node:sqlite"],
      },
    },
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    resolve: {
      alias: {
        "@shared": resolve("src/shared"),
      },
    },
  },
  renderer: {
    define: { __AIVORA_RELEASE__: JSON.stringify(identity) },
    root: resolve("src/renderer"),
    resolve: {
      alias: {
        "@shared": resolve("src/shared"),
        "@renderer": resolve("src/renderer"),
      },
    },
    build: {
      rollupOptions: {
        output: {
          manualChunks(id) {
            if (id.includes("node_modules/three")) {
              return "vendor-three";
            }
            return undefined;
          },
        },
      },
    },
    plugins: [react(), tailwindcss()],
  },
});
