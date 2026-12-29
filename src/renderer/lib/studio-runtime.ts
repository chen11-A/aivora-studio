import type { AivoraDesktopApi } from "../../shared/ipc-contract";

type RuntimeWindow = {
  aivora?: Partial<AivoraDesktopApi>;
  location: Pick<Location, "protocol" | "search">;
  navigator?: Pick<Navigator, "userAgent">;
};

// A partial preload bridge can look healthy until the first save or close.
const required = [
  "listProjects", "openProject", "updateEpisode", "updateShot",
  "getModelCenter", "onFlushBeforeClose", "notifyFlushComplete",
] as const satisfies readonly (keyof AivoraDesktopApi)[];

export function resolveStudioRuntime(win: RuntimeWindow): "desktop" | "demo" | "blocked" {
  const bridge = win.aivora;
  if (bridge) return required.every((key) => typeof bridge[key] === "function") ? "desktop" : "blocked";
  if (win.location.protocol === "file:" || /Electron\//i.test(win.navigator?.userAgent ?? "")) return "blocked";
  return /^https?:$/.test(win.location.protocol) && new URLSearchParams(win.location.search).get("demo") === "1"
    ? "demo"
    : "blocked";
}
