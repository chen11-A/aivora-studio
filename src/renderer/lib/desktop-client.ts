import { resolveStudioRuntime } from "./studio-runtime";
import type { AivoraDesktopApi } from "../../shared/ipc-contract";
import { createBrowserPreviewApi } from "./browser-preview-api";

let cachedClient: AivoraDesktopApi | null = null;

/**
 * Resolves the sandboxed Electron preload bridge (`window.aivora`) in desktop builds,
 * or lazily initializes a deterministic in-memory preview fallback for browser/happy-dom tests.
 */
export function getDesktopClient(): AivoraDesktopApi {
  const mode = (import.meta as ImportMeta & { env?: { MODE?: string } }).env?.MODE;
  const runtime = typeof window !== "undefined" ? resolveStudioRuntime(window) : "blocked";
  if (runtime === "desktop") {
    return new Proxy(window.aivora!, {
      get(target, key) {
        if (window.aivora !== target || resolveStudioRuntime(window) !== "desktop")
          throw new Error("桌面连接已中断，已保留当前草稿，请恢复连接后重试保存。");
        return Reflect.get(target, key);
      },
    });
  }
  if (runtime !== "demo") {
    const testWindow = mode === "test" && (typeof window === "undefined" ||
      (window.location?.protocol !== "file:" && !/Electron\//i.test(window.navigator?.userAgent ?? "")));
    if (!testWindow) throw new Error("桌面连接不可用，已停止编辑以保护作品。请重启应用并检查 preload 日志。");
    if (typeof window !== "undefined" && window.aivora) return window.aivora;
  }
  if (!cachedClient) cachedClient = createBrowserPreviewApi();
  return cachedClient;
}
