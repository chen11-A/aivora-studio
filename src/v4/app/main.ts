import { bundledSubtitleFontPath, configureLinuxFonts } from "./linux-fontconfig";

// A synchronous bootstrap is intentional: Rollup hoists static Electron imports.
// Chromium must inherit the app-private Fontconfig before any desktop module runs.
const cleanup = configureLinuxFonts(bundledSubtitleFontPath(process.resourcesPath, __dirname));
if (cleanup) {
  const release = () => {
    try { cleanup(); }
    catch (error) { console.error("[AIVORA] 字体临时配置清理失败", error); }
  };
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { app } = require("electron") as typeof import("electron");
  app.once("will-quit", release);
  process.once("exit", release);
}
// Separate synchronized Rollup entry, retaining index.js as every existing launcher entry.
// eslint-disable-next-line @typescript-eslint/no-require-imports
require("./desktop-main.js");
