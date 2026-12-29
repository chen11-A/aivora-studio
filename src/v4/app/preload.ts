import { contextBridge, ipcRenderer } from "electron";
import type { V4Desktop } from "./contracts";

const api: V4Desktop = {
  request: (message) => ipcRenderer.invoke("v4:request", message),
};
contextBridge.exposeInMainWorld("aivoraV4", api);
