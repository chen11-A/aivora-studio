import { observeVideoFile } from "../storage/video-audio-evidence";
import { hasRepair } from "../../shared/repair-triage";
import { assertTakeMutable } from "../storage/local-rejection";
import { titleShot } from "../media/title-shot";
import { applyBatchTransitions } from "../storage/batch-transitions";
import { manageRhythmCards } from "../storage/rhythm-cards";
import { IPC_CHANNELS } from "../../shared/ipc-contract";
import type { TakeKind, UpdateShotInput } from "../../shared/types/domain";

import { probeFfmpegStatus } from "../media/ffmpeg-locator";
import { probeFileDurationSec } from "../media/motion-filters";
import { checkVideoFileCoverage } from "../media/source-coverage";
import { resolveConfinedMediaPath } from "../media/media-protocol";
import { isVideoMediaPath } from "../../shared/media-selection";
import { selectVideoPreservingAudio } from "../media/select-video-preserving-audio";
import { restoreVideoSelectionSnapshot } from "../storage/take-selection-history";
import { saveCandidateReview } from "../storage/save-candidate-review";
import type { TakeSelectionSnapshot } from "../../shared/take-selection-history";

import { importAssetImage, importShotTake } from "./import-local-media";
import type { ConfirmedVideoPacks } from "../media/confirmed-video-pack";
import { createAuthorizedIpcRegistrar, resolveOrPickOpenFile } from "./ipc-helpers";

import type { registerIpcHandlers } from "./register-ipc";

export function registerImportHandlers(
  handle: ReturnType<typeof createAuthorizedIpcRegistrar>,
  deps: Parameters<typeof registerIpcHandlers>[0],
  nativeVideoPacks: ConfirmedVideoPacks,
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
  handle(IPC_CHANNELS.IMPORT_ASSET_IMAGE, (input: Parameters<typeof importAssetImage>[1]) =>
    guardImport("导入参考图失败", () => importAssetImage(deps, input)),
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
  handle(IPC_CHANNELS.BATCH_TRANSITIONS, (input: Parameters<typeof applyBatchTransitions>[1]) =>
    applyBatchTransitions(deps.projects, input));
  handle(IPC_CHANNELS.UPDATE_SHOT, (input: UpdateShotInput) => deps.projects.updateShot(input));
  handle(IPC_CHANNELS.SAVE_CANDIDATE_REVIEW, (input: Parameters<typeof saveCandidateReview>[1]) =>
    saveCandidateReview(deps.projects, input),
  );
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
      let audioProbe: { digest: string; present: boolean } | undefined;
      let verifiedDurationSec: number | undefined;
      if (input.selectionRestore) {
        if (input.kind !== "video" || !input.takeId || input.keepOriginalAudio || input.candidateTiming ||
            input.selectionRestore.target?.selectedVideoTakeId !== input.takeId) {
          throw new Error("视频恢复目标不匹配");
        }
        return restoreVideoSelectionSnapshot(deps.projects, {
          projectId: input.projectId,
          shotId: input.shotId,
          expected: input.selectionRestore.expected,
          target: input.selectionRestore.target,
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
        if (hasRepair(input.projectId, shot, ws.takes))
          throw new Error("返修需保留原声，请刷新候选后确认保声采用。");
        if (isVideoMediaPath(take.mediaPath)) {
          const ff = await probeFfmpegStatus();
          const file = resolveConfinedMediaPath(ws.dirPath, take.mediaPath);
          if (!ff.available || !ff.ffprobePath || !file) throw new Error("无法核验候选视频的画面与声音时长。");
          const digest = take.mediaSha256;
          const checkFile = digest && observeVideoFile(file, digest);
          const problem = await checkVideoFileCoverage({
            onAudio: present => { if (digest) audioProbe = { digest, present }; },
            workspace: ws,
            shot,
            file,
            ffprobePath: ff.ffprobePath,
            keepOriginalAudio: input.keepOriginalAudio,
          });
          if (problem) throw new Error(problem);
          verifiedDurationSec = (await probeFileDurationSec(file, "video")) ?? undefined;
          if (checkFile) await checkFile();
          const now = deps.projects.openProject(input.projectId);
          const current = now.shots.find(s => s.id === shot.id);
          const next = now.takes.find(t => t.id === take.id);
          if (now.dirPath !== ws.dirPath || current?.updatedAt !== shot.updatedAt || next?.mediaSha256 !== digest ||
              next?.mediaPath !== take.mediaPath || resolveConfinedMediaPath(now.dirPath, take.mediaPath) !== file)
            throw Error("作品、裁窗或候选在核对期间发生变化，请重新选择。");
        }
      }
      assertTakeMutable(deps.projects.openProject(input.projectId), input.takeId);
      return deps.projects.selectTake({ ...input, verifiedDurationSec }, audioProbe);
    },
  );
  handle(IPC_CHANNELS.TITLE_SHOT, (input: Parameters<typeof titleShot>[1]) => titleShot(deps.projects, input));
  handle(IPC_CHANNELS.MANAGE_RHYTHM_CARDS, (input: Parameters<typeof manageRhythmCards>[1]) =>
    manageRhythmCards(deps.projects, input),
  );
  handle(
    IPC_CHANNELS.ADD_SYNTHETIC_TAKE,
    (input: { projectId: string; shotId: string; kind: TakeKind; label?: string }) =>
      deps.projects.addSyntheticTake(input),
  );
  handle(IPC_CHANNELS.IMPORT_SHOT_TAKE, (input: Parameters<typeof importShotTake>[1]) =>
    guardImport("导入本地素材失败", () => importShotTake(deps, input, nativeVideoPacks)),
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
