import type { BrowserWindow } from "electron";
import type { AivoraDesktopApi } from "../../shared/ipc-contract";
import type { ProjectStore } from "../storage/project-store";
import type { ConfirmedVideoPacks } from "../media/confirmed-video-pack";
import { probeFfmpegStatus } from "../media/ffmpeg-locator";
import { probeFileDurationSec } from "../media/motion-filters";
import { checkVideoFileCoverage } from "../media/source-coverage";
import { sha256FileSyncChunked } from "../storage/cas-file";
import { resolveOrPickOpenFile } from "./ipc-helpers";
import { pickFlowReturn } from "./pick-flow-return";

type Dependencies = { projects: ProjectStore; getWindow: () => BrowserWindow | null };

export async function importAssetImage(deps: Dependencies, input: Parameters<AivoraDesktopApi["importAssetImage"]>[0]) {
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
}

export async function importShotTake(deps: Dependencies, input: Parameters<AivoraDesktopApi["importShotTake"]>[0], nativeVideoPacks: ConfirmedVideoPacks) {
  if ("flowReturnEpisodeId" in input) {
    if (!input.flowReturnEpisodeId || input.kind !== "video" || input.adoptImmediately || input.sourceFilePath)
      throw new Error("关联回片仅允许手动选择并加入候选。");
    return pickFlowReturn(deps.getWindow(), deps.projects, nativeVideoPacks, input.projectId, input.flowReturnEpisodeId, input.shotId);
  }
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
  let verifiedAudio: boolean | undefined;
  if (input.kind === "video" && input.adoptImmediately === true) {
    const ws = deps.projects.openProject(input.projectId);
    const shot = ws.shots.find((item) => item.id === input.shotId);
    const ff = await probeFfmpegStatus();
    if (!shot || !ff.available || !ff.ffprobePath) throw new Error("无法核验导入视频的画面与声音时长。");
    const problem = await checkVideoFileCoverage({ workspace: ws, shot, file: picked.filePath, ffprobePath: ff.ffprobePath,
      onAudio: value => { verifiedAudio = value; } });
    if (problem) throw new Error(problem);
  }
  const workspace = deps.projects.importShotTakeFromPath({
    projectId: input.projectId, shotId: input.shotId, kind: input.kind,
    audioProbe: verifiedAudio === undefined ? undefined : { digest: incomingHash, present: verifiedAudio },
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
}
