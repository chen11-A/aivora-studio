import { contextBridge, ipcRenderer, webUtils } from "electron";
import {
  IPC_EVENT_SPEC,
  IPC_INVOKE_SPEC,
  type IpcEventMethodName,
  type IpcInvokeMethodName,
} from "../shared/ipc-bridge-spec";
import { IPC_CHANNELS, type AivoraDesktopApi } from "../shared/ipc-contract";

function createPreloadApi(): AivoraDesktopApi {
  const invokeMethods = {} as Pick<AivoraDesktopApi, IpcInvokeMethodName>;
  for (const [method, channel] of Object.entries(IPC_INVOKE_SPEC) as Array<
    [IpcInvokeMethodName, string]
  >) {
    (invokeMethods as Record<string, (...args: unknown[]) => Promise<unknown>>)[method] = (
      ...args: unknown[]
    ) => ipcRenderer.invoke(channel, ...args);
  }

  const eventMethods = {} as Pick<AivoraDesktopApi, IpcEventMethodName>;
  for (const [method, spec] of Object.entries(IPC_EVENT_SPEC) as Array<
    [IpcEventMethodName, { channel: string; forwardPayload: boolean }]
  >) {
    (eventMethods as Record<string, (listener: (payload?: unknown) => void) => () => void>)[
      method
    ] = (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, payload?: unknown) => {
        if (spec.forwardPayload) listener(payload);
        else listener();
      };
      ipcRenderer.on(spec.channel, handler);
      return () => ipcRenderer.removeListener(spec.channel, handler);
    };
  }

  return {
    ...invokeMethods,
    ...eventMethods,
    notifyFlushComplete: (ok) => {
      ipcRenderer.send(IPC_CHANNELS.APP_FLUSH_COMPLETE, ok);
    },
    mediaUrl: (projectId, relativePath) =>
      `aivora-media://${encodeURIComponent(projectId)}/${relativePath
        .replace(/^\/+/, "")
        .split("/")
        .map(encodeURIComponent)
        .join("/")}`,
    resolveDroppedFilePath: (file: File) => {
      try {
        return webUtils.getPathForFile(file) || null;
      } catch {
        return null;
      }
    },
  };
}

contextBridge.exposeInMainWorld("aivora", createPreloadApi());
