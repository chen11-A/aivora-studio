import type { IpcMainInvokeEvent } from "electron";
import { V3_IPC_CHANNELS } from "../../shared/types/v3-ipc";
import { getOrCreateMediaFilmstrip } from "../media/thumbnail-sprites";
import type { ProjectStore } from "../storage/project-store";
import { createAuthorizedIpcRegistrar } from "./ipc-helpers";

export function registerV3ExtraIpcHandlers(deps: {
  projects: ProjectStore;
  assertAuthorized: (event: IpcMainInvokeEvent) => void;
}): void {
  const handle = createAuthorizedIpcRegistrar(deps.assertAuthorized);

  handle(
    V3_IPC_CHANNELS.GET_MEDIA_FILMSTRIP,
    async (input: {
      projectId: string;
      mediaPath: string;
      tileCount?: number;
      trimInSec?: number;
      trimOutSec?: number;
    }) => {
      const ws = deps.projects.openProject(input.projectId);
      return getOrCreateMediaFilmstrip({
        projectDir: ws.dirPath,
        mediaPath: input.mediaPath,
        tileCount: input.tileCount,
        trimInSec: input.trimInSec,
        trimOutSec: input.trimOutSec,
      });
    },
  );
}
