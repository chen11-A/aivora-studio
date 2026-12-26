import { createHash } from "node:crypto";
import { createReadStream, statSync } from "node:fs";
import { z } from "zod";
import { resolveConfinedMediaPath } from "../media/media-protocol";
import { probeFileDurationSec } from "../media/motion-filters";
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
      const watchSnap = getActiveDownloadWatchSnapshot(input.projectId);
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
      episodeId: string;
      projectId: string;
      itemId: string;
      shotId: string;
      adoptImmediately?: boolean;
    }) =>
      globalExternalReturnInbox.assignItemToShot({
        projects: deps.projects,
        projectId: input.projectId,
        itemId: input.itemId,
        episodeId: input.episodeId,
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

  const id = z.string().trim().min(1);
  const seconds = z.number().finite().nonnegative();
  const split = z.object({
    projectId: id, shotId: id, expectedTakeId: id,
    expectedTrimInSec: seconds, expectedTrimOutSec: seconds,
    cutPointsSec: z.array(seconds).nonempty(),
  });
  const assign = z.object({
    projectId: id, sourceTakeId: id,
    assignments: z.array(z.object({ shotId: id, trimInSec: seconds, trimOutSec: seconds })).nonempty(),
  });

  handle(V3_IPC_CHANNELS.SPLIT_LONG_TAKE_MULTI_CUT, async (raw: unknown) => {
    const input = split.parse(raw);
    const verifiedDurationSec = await verifyLongTake(deps.projects, input.projectId, input.expectedTakeId);
    const workspace = deps.projects.openProject(input.projectId);
    const shot = workspace.shots.find(s => s.id === input.shotId);
    if (!shot || shot.selectedVideoTakeId !== input.expectedTakeId ||
        shot.trimInSec !== input.expectedTrimInSec || shot.trimOutSec !== input.expectedTrimOutSec) {
      throw new Error("采用版本或裁切范围已变化，请重新核对切点。");
    }
    const displayedDuration = workspace.takes.find(t => t.id === input.expectedTakeId)?.durationSec ?? shot.durationSec;
    const end = (duration: number) => shot.trimOutSec > shot.trimInSec + 0.1
      ? Math.min(duration, shot.trimOutSec) : duration;
    if (Math.abs(end(displayedDuration) - end(verifiedDurationSec)) > 0.05) {
      throw new Error("实测片尾与预览不一致，请先重新核对原片时长。");
    }
    const res = deps.projects.withProjectDb(input.projectId, db =>
      splitShotByMultiCutPointsInDb(db, { ...input, verifiedDurationSec }));
    return { ...res, workspace: deps.projects.openProject(input.projectId) };
  });

  handle(V3_IPC_CHANNELS.ASSIGN_SHARED_TAKE_SEGMENTS, async (raw: unknown) => {
    const input = assign.parse(raw);
    const verifiedDurationSec = await verifyLongTake(deps.projects, input.projectId, input.sourceTakeId);
    const res = deps.projects.withProjectDb(input.projectId, db =>
      assignSharedTakeSegmentsToShotsInDb(db, { ...input, verifiedDurationSec }));
    return { ...res, workspace: deps.projects.openProject(input.projectId) };
  });
}

async function verifyLongTake(projects: ProjectStore, projectId: string, takeId: string) {
  const ws = projects.openProject(projectId);
  const take = ws.takes.find(t => t.id === takeId && t.kind === "video");
  const file = take && resolveConfinedMediaPath(ws.dirPath, take.mediaPath);
  if (!take || !file) throw new Error("请重新选择有效的长原片。");
  const before = statSync(file);
  const duration = await probeFileDurationSec(file, "video");
  if (!duration || !Number.isFinite(duration) || duration <= 0) throw new Error("无法核实长原片时长。");
  if (take.mediaSha256) {
    const digest = createHash("sha256");
    for await (const chunk of createReadStream(file)) digest.update(chunk);
    if (digest.digest("hex") !== take.mediaSha256) throw new Error("长原片内容已变化，请重新导入。");
  }
  const latest = projects.openProject(projectId);
  const current = latest.takes.find(t => t.id === takeId && t.kind === "video");
  const after = statSync(file);
  if (!current || resolveConfinedMediaPath(latest.dirPath, current.mediaPath) !== file ||
      take.mediaSha256 !== current.mediaSha256 || before.size !== after.size ||
      before.ctimeMs !== after.ctimeMs || before.mtimeMs !== after.mtimeMs || before.ino !== after.ino) {
    throw new Error("核对期间长原片已变化，请重新检查。");
  }
  return duration;
}
