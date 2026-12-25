import {
  dialog,
  ipcMain,
  type BrowserWindow,
  type FileFilter,
  type IpcMainInvokeEvent,
} from "electron";
import { withTrackedActivity } from "./activity-tracker";

export type AuthorizedIpcRegistrar = <Args extends unknown[], Result>(
  channel: string,
  fn: (...args: Args) => Result | Promise<Result>,
) => void;

/**
 * Creates an idempotent, sender-frame-authorized `ipcMain.handle` registrar.
 * Calls `ipcMain.removeHandler(channel)` first so re-registration in tests/HMR never throws.
 */
export function createAuthorizedIpcRegistrar(
  assertAuthorized: (event: IpcMainInvokeEvent) => void,
): AuthorizedIpcRegistrar {
  return <Args extends unknown[], Result>(
    channel: string,
    fn: (...args: Args) => Result | Promise<Result>,
  ) => {
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, (event, ...args) => {
      assertAuthorized(event);
      return withTrackedActivity(() => fn(...(args as Args)));
    });
  };
}

export async function resolveOrPickOpenFile(input: {
  sourceFilePath?: string;
  getWindow: () => BrowserWindow | null;
  title: string;
  filters: FileFilter[];
  cancelMessage: string;
}): Promise<{ ok: true; filePath: string } | { ok: false; canceled?: boolean; message: string }> {
  const direct = input.sourceFilePath?.trim();
  if (direct) return { ok: true, filePath: direct };
  const win = input.getWindow();
  if (!win) return { ok: false, message: "窗口不可用" };
  const chosen = await dialog.showOpenDialog(win, {
    title: input.title,
    properties: ["openFile"],
    filters: input.filters,
  });
  if (chosen.canceled || !chosen.filePaths[0]) {
    return { ok: false, canceled: true, message: input.cancelMessage };
  }
  return { ok: true, filePath: chosen.filePaths[0] };
}
