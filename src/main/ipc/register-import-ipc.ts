import { IPC_CHANNELS } from "../../shared/ipc-contract";
import type { TakeKind, UpdateShotInput } from "../../shared/types/domain";

import { probeFfmpegStatus } from "../media/ffmpeg-locator";
import { probeFileDurationSec } from "../media/motion-filters";
import { checkVideoFileCoverage } from "../media/source-coverage";
import { resolveConfinedMediaPath } from "../media/media-protocol";
import { isVideoMediaPath } from "../../shared/media-selection";
import { selectVideoPreservingAudio } from "../media/select-video-preserving-audio";
import { restoreVideoSelectionSnapshot } from "../storage/take-selection-history";
import type { TakeSelectionSnapshot } from "../../shared/take-selection-history";

import { sha256FileSyncChunked } from "../storage/cas-file";
import { createAuthorizedIpcRegistrar, resolveOrPickOpenFile } from "./ipc-helpers";

import type { registerIpcHandlers } from "./register-ipc";

export function registerImportHandlers(
  handle: ReturnType<typeof createAuthorizedIpcRegistrar>,
  deps: Parameters<typeof registerIpcHandlers>[0],
) {
  const guardImport = async <T extends { ok: boolean; message: string }>(
    fallback: string,
    fn: () => Promise<T>,
  ): Promise<T | { ok: false; message: string }> => {
    try {
      return await fn();
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : fallback };
    }
  };
  handle(
    IPC_CHANNELS.IMPORT_ASSET_IMAGE,
    (input: { projectId: string; assetId: string; sourceFilePath?: string }) =>
      guardImport("导入参考图失败", async () => {
        const picked = await resolveOrPickOpenFile({
          sourceFilePath: input.sourceFilePath, getWindow: deps.getWindow,
          title: "选择角色或场景定妆参考图",
          filters: [{ name: "图片素材", extensions: ["png", "jpg", "jpeg", "webp"] }],
          cancelMessage: "已取消选择参考图",
        });
        if (!picked.ok) return { ok: false, message: picked.message };
        const asset = deps.projects.importAssetImageFromPath({
          projectId: input.projectId, assetId: input.assetId, sourceFilePath: picked.filePath,
        });
        const keptConfirmed =
          asset.lockedRef && asset.candidatePaths[0] && asset.candidatePaths[0] !== asset.mediaPath;
        return {
          ok: true, asset,
          message: keptConfirmed
            ? "新图片已加入候选列表，原已确认参考保持不变，请在右侧确认采用"
            : "定妆参考图已更新并保留历史候选",
        };
      }),
  );
  handle(
    IPC_CHANNELS.SELECT_ASSET_CANDIDATE,
    (input: { projectId: string; assetId: string; mediaPath: string }) =>
      deps.projects.selectAssetCandidate(input),
  );

  handle(
    IPC_CHANNELS.CREATE_SHOT,
    (input: { projectId: string; episodeId: string; sceneId: string; beforeShotId?: string | null }) =>
      deps.projects.createShot(input),
  );
  handle(
    IPC_CHANNELS.MOVE_SHOT,
    (input: { projectId: string; shotId: string; direction: "up" | "down" }) =>
      deps.projects.moveShot(input),
  );
  handle(IPC_CHANNELS.DELETE_SHOT, (input: { projectId: string; shotId: string }) =>
    deps.projects.deleteShot(input),
  );
  handle(IPC_CHANNELS.UPDATE_SHOT, (input: UpdateShotInput) => deps.projects.updateShot(input));
  handle(
    IPC_CHANNELS.SELECT_TAKE,
    async (input: {
      projectId: string;
      shotId: string;
      takeId: string;
      kind: TakeKind;
      keepOriginalAudio?: boolean;
      candidateTiming?: import("../../shared/candidate-video-timing").CandidateVideoTiming;
      selectionRestore?: { expected: TakeSelectionSnapshot; target: TakeSelectionSnapshot };
    }) => {
      let verifiedDurationSec: number | undefined;
      if (input.selectionRestore) {
        if (input.kind !== "video" || input.selectionRestore.target.selectedVideoTakeId !== input.takeId) {
          throw new Error("视频恢复目标不匹配");
        }
        return restoreVideoSelectionSnapshot(deps.projects, {
          projectId: input.projectId,
          shotId: input.shotId,
          ...input.selectionRestore,
        });
      }
      if (input.candidateTiming && (input.kind !== "video" || !input.keepOriginalAudio)) {
        throw new Error("候选变速需与保留原声一起确认。");
      }
      if (input.kind === "video" && input.keepOriginalAudio) {
        return selectVideoPreservingAudio(deps.projects, input);
      }
      if (input.kind === "video") {
        const ws = deps.projects.openProject(input.projectId);
        const shot = ws.shots.find((item) => item.id === input.shotId);
        const take = ws.takes.find((item) => item.id === input.takeId && item.shotId === input.shotId && item.kind === "video");
        if (!shot || !take) throw new Error("指定的候选视频不存在。");
        if (isVideoMediaPath(take.mediaPath)) {
          const ff = await probeFfmpegStatus();
          const file = resolveConfinedMediaPath(ws.dirPath, take.mediaPath);
          if (!ff.available || !ff.ffprobePath || !file) throw new Error("无法核验候选视频的画面与声音时长。");
          const problem = await checkVideoFileCoverage({
            workspace: ws,
            shot,
            file,
            ffprobePath: ff.ffprobePath,
            keepOriginalAudio: input.keepOriginalAudio,
          });
          if (problem) throw new Error(problem);
          verifiedDurationSec = (await probeFileDurationSec(file, "video")) ?? undefined;
        }
      }
      return deps.projects.selectTake({ ...input, verifiedDurationSec });
    },
  );
  handle(
    IPC_CHANNELS.ADD_SYNTHETIC_TAKE,
    (input: { projectId: string; shotId: string; kind: TakeKind; label?: string }) =>
      deps.projects.addSyntheticTake(input),
  );
  handle(
    IPC_CHANNELS.IMPORT_SHOT_TAKE,
    (input: { projectId: string; shotId: string; kind: TakeKind; sourceFilePath?: string; adoptImmediately?: boolean }) =>
      guardImport("导入本地素材失败", async () => {
        const picked = await resolveOrPickOpenFile({
          sourceFilePath: input.sourceFilePath, getWindow: deps.getWindow,
          title:
            input.kind === "video" ? "导入镜头视频作为新版本"
              : input.kind === "image" ? "导入镜头图片作为新版本" : "导入镜头对白配音",
          filters:
            input.kind === "video" ? [{ name: "视频素材", extensions: ["mp4", "webm", "mov", "m4v", "mkv"] }]
              : input.kind === "image" ? [{ name: "图片素材", extensions: ["png", "jpg", "jpeg", "webp"] }]
                : [{ name: "音频素材", extensions: ["mp3", "wav", "m4a", "aac", "ogg", "flac"] }],
          cancelMessage: "已取消导入素材",
        });
        if (!picked.ok) return { ok: false, message: picked.message };
        const current = deps.projects.openProject(input.projectId);
        const incomingHash = sha256FileSyncChunked(picked.filePath);
        if (current.takes.some((take) => take.rejected && take.mediaSha256 === incomingHash)) {
          return { ok: false, message: "这份素材已被拒绝，请选择不同素材；原记录仍在历史中。" };
        }
        const durationSec =
          input.kind === "video" || input.kind === "speech"
            ? await probeFileDurationSec(picked.filePath, input.kind)
            : null;
        if (input.kind === "video" && input.adoptImmediately === true) {
          const ws = deps.projects.openProject(input.projectId);
          const shot = ws.shots.find((item) => item.id === input.shotId);
          const ff = await probeFfmpegStatus();
          if (!shot || !ff.available || !ff.ffprobePath) throw new Error("无法核验导入视频的画面与声音时长。");
          const problem = await checkVideoFileCoverage({ workspace: ws, shot, file: picked.filePath, ffprobePath: ff.ffprobePath });
          if (problem) throw new Error(problem);
        }
        const workspace = deps.projects.importShotTakeFromPath({
          projectId: input.projectId, shotId: input.shotId, kind: input.kind,
          sourceFilePath: picked.filePath, durationSec, preserveExistingSelection: input.adoptImmediately !== true,
        });
        const durNote = durationSec ? `（实测 ${durationSec}s）` : "";
        return {
          ok: true,
          workspace,
          message: input.adoptImmediately === true
            ? `已导入本地素材${durNote}并设为当前选用版本`
            : `已导入本地素材${durNote}作为候选，原选版保持不变`,
        };
      }),
  );

  handle(IPC_CHANNELS.IMPORT_PROJECT_BGM, (projectId: string, sourceFilePath?: string) =>
    guardImport("导入背景音乐失败", async () => {
      const picked = await resolveOrPickOpenFile({
        sourceFilePath, getWindow: deps.getWindow, title: "选择项目背景音乐（BGM）",
        filters: [{ name: "音频文件", extensions: ["mp3", "wav", "m4a", "aac", "ogg", "flac"] }],
        cancelMessage: "已取消导入背景音乐",
      });
      if (!picked.ok) return { ok: false, message: picked.message };
      const workspace = deps.projects.importProjectBgmFromPath(projectId, picked.filePath);
      return { ok: true, workspace, message: "已导入背景音乐并绑定至配乐轨" };
    }),
  );

  handle(IPC_CHANNELS.CLEAR_PROJECT_BGM, (projectId: string) =>
    deps.projects.updateProjectSettings({ projectId, bgmAssetId: null }),
  );

}
