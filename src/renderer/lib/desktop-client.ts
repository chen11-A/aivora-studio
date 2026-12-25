import type { AivoraDesktopApi } from "../../shared/ipc-contract";
import { createBrowserPreviewApi } from "./browser-preview-api";

let cachedClient: AivoraDesktopApi | null = null;

/**
 * Resolves the sandboxed Electron preload bridge (`window.aivora`) in desktop builds,
 * or lazily initializes a deterministic in-memory preview fallback for browser/happy-dom tests.
 */
export function getDesktopClient(): AivoraDesktopApi {
  if (typeof window !== "undefined" && window.aivora) return window.aivora;
  if (typeof window !== "undefined" && window.location.protocol === "file:") {
    throw new Error("桌面连接不可用，已停止编辑以保护作品。请重启应用并检查 preload 日志。");
  }
  const mode = (import.meta as ImportMeta & { env?: { MODE?: string } }).env?.MODE;
  if (mode !== "test" && (typeof window === "undefined" || new URLSearchParams(window.location.search).get("demo") !== "1")) {
    throw new Error("桌面连接不可用。浏览器演示需显式使用 ?demo=1，演示数据不会保存。");
  }
  if (!cachedClient) cachedClient = createBrowserPreviewApi();
  return cachedClient;
}
