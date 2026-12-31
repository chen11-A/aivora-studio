import { contextBridge, ipcRenderer } from "electron";
import type { Snapshot, V4Desktop } from "./contracts";

const api: V4Desktop = {
  request: (message) => ipcRenderer.invoke("v4:request", message),
  onExternalUpdate: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: { directory: string; snapshot: Snapshot }) => {
      listener(payload);
    };
    ipcRenderer.on("v4:external-update", handler);
    return () => {
      ipcRenderer.removeListener("v4:external-update", handler);
    };
  },
};
contextBridge.exposeInMainWorld("aivoraV4", api);
