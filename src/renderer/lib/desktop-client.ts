import type { AivoraDesktopApi } from "../../shared/ipc-contract";
import { createBrowserPreviewApi } from "./browser-preview-api";

let cachedClient: AivoraDesktopApi | null = null;

/**
 * Resolves the sandboxed Electron preload bridge (`window.aivora`) in desktop builds,
 * or lazily initializes a deterministic in-memory preview fallback for browser/happy-dom tests.
 */
export function getDesktopClient(): AivoraDesktopApi {
  if (typeof window !== "undefined" && window.aivora) return window.aivora;
  if (!cachedClient) cachedClient = createBrowserPreviewApi();
  return cachedClient;
}
