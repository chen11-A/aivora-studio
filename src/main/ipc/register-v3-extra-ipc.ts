import type { IpcMainInvokeEvent } from "electron";
import { V3_IPC_CHANNELS } from "../../shared/types/v3-ipc";
import {
  deleteCandidateTakeInProject,
  globalExternalReturnInbox,
  updateTakeMetaInProject,
} from "../media/external-return-inbox";
import { getOrCreateMediaFilmstrip } from "../media/thumbnail-sprites";
import {
  assignSharedTakeSegmentsToShotsInDb,
  splitShotByMultiCutPointsInDb,
} from "../storage/shared-long-take-split";
import type { ProjectStore } from "../storage/project-store";
import { createAuthorizedIpcRegistrar } from "./ipc-helpers";
import { getActiveDownloadWatchSnapshot } from "./register-external-ipc";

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

  handle(
    V3_IPC_CHANNELS.INBOX_LIST_ITEMS,
    async (input: { projectId: string; episodeId?: string | null }) => {
      const ws = deps.projects.openProject(input.projectId);
      const watchSnap = getActiveDownloadWatchSnapshot();
      return globalExternalReturnInbox.listWithRecommendations({
        workspace: ws,
        episodeId: input.episodeId,
        watchEnabled: watchSnap.enabled,
        watchFolderDir: watchSnap.folderDir,
      });
    },
  );

  handle(
    V3_IPC_CHANNELS.INBOX_ASSIGN_ITEM,
    async (input: {
      projectId: string;
      itemId: string;
      shotId: string;
      adoptImmediately?: boolean;
    }) =>
      globalExternalReturnInbox.assignItemToShot({
        projects: deps.projects,
        projectId: input.projectId,
        itemId: input.itemId,
        shotId: input.shotId,
        adoptImmediately: input.adoptImmediately,
      }),
  );

  handle(V3_IPC_CHANNELS.INBOX_DISMISS_ITEM, (input: { itemId: string }) =>
    globalExternalReturnInbox.dismiss(input.itemId),
  );

  handle(
    V3_IPC_CHANNELS.TAKE_UPDATE_META,
    (input: {
      projectId: string;
      takeId: string;
      rating?: number;
      favorite?: boolean;
      rejected?: boolean;
    }) => updateTakeMetaInProject(deps.projects, input),
  );

  handle(
    V3_IPC_CHANNELS.TAKE_DELETE_CANDIDATE,
    (input: { projectId: string; shotId: string; takeId: string }) =>
      deleteCandidateTakeInProject(deps.projects, input),
  );

  handle(
    V3_IPC_CHANNELS.SPLIT_LONG_TAKE_MULTI_CUT,
    (input: { projectId: string; shotId: string; cutPointsSec: number[] }) => {
      const res = deps.projects.withProjectDb(input.projectId, (db) =>
        splitShotByMultiCutPointsInDb(db, input),
      );
      return { ...res, workspace: deps.projects.openProject(input.projectId) };
    },
  );

  handle(
    V3_IPC_CHANNELS.ASSIGN_SHARED_TAKE_SEGMENTS,
    (input: {
      projectId: string;
      sourceTakeId: string;
      assignments: Array<{ shotId: string; trimInSec: number; trimOutSec: number }>;
    }) => {
      const res = deps.projects.withProjectDb(input.projectId, (db) =>
        assignSharedTakeSegmentsToShotsInDb(db, input),
      );
      return { ...res, workspace: deps.projects.openProject(input.projectId) };
    },
  );
}
