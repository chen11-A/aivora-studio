import { isEpisodeFrozen } from "../../shared/rework-impact";
import { randomUUID } from "node:crypto";
import { previewTimelineSnapshotKey } from "../../shared/preview-timeline";
import { isVideoMediaPath, resolveActiveVisualTake } from "../../shared/media-selection";
import type { V33DirectorDesktopApi } from "../../shared/types/v33-director-ipc";
import { hashConfinedFile } from "../jobs/locked-media-integrity";
import { prepareVideoPreservingAudio } from "../media/select-video-preserving-audio";
import { renderSeamEpisodeComparison } from "../media/seam-episode-comparison";
import type { ProjectStore } from "../storage/project-store";
import { acceptShotFeedbackAiTurn, linkedShotFeedbackContext, listShotFeedbackAiTurns } from "../storage/shot-feedback";
import { acceptDirectorShotAssistantProposal } from "./director-feedback-assist";

type Command = V33DirectorDesktopApi["directorAcceptShotAssistantProposalV33"];
const comparisons = new Map<string, string>();

export async function runFeedbackCommand(projects: ProjectStore, input: Parameters<Command>[0]): ReturnType<Command> {
  try {
    const { projectId, shotId, turnId, candidateId, operation, previewToken } = input;
    if (operation === "undo") {
      return { ok: true, workspace: acceptShotFeedbackAiTurn(projects, input, "undo"), message: "已恢复采纳前的镜头及声音。" };
    }
    if (operation === undefined && !candidateId && !previewToken) return acceptDirectorShotAssistantProposal(projects, input);
    const directPreview = operation === "preview_candidate";
    if (!candidateId || (!directPreview && operation !== "compare" && operation !== "adopt")) throw new Error("未知的候选操作。");
    const ws = projects.openProject(projectId);
    const shot = ws.shots.find(s => s.id === shotId);
    const turn = directPreview ? undefined : listShotFeedbackAiTurns(projects, projectId, shotId).find(t => t.id === turnId);
    const take = ws.takes.find(t => t.id === candidateId && t.shotId === shotId && t.kind === "video" && !t.rejected);
    if (!shot || !take || !isVideoMediaPath(take.mediaPath) || shot.selectedVideoTakeId === candidateId)
      throw new Error("请选择本镜未采用的视频。");
    if (!directPreview && (!turn?.proposal || turn.acceptedAt || turn.approvedContext !== linkedShotFeedbackContext(projects, ws, shotId, turn)))
      throw new Error("提案不存在、已采用或上下文已变化。");
    const original = resolveActiveVisualTake(shot, ws.takes);
    const digest = previewTimelineSnapshotKey(ws, shot.episodeId);
    if (directPreview && (turnId || previewToken || input.episodeId !== shot.episodeId || input.expectedTimeline !== digest))
      throw new Error("候选或分集已变化，请重新打开对比。");
    if (directPreview && !original) throw new Error("请先采用原版画面再进行整场对比。");
    if (operation === "adopt" && (shot.locked || isEpisodeFrozen(ws, shot.episodeId)))
      throw new Error("镜头或分集已冻结，仅可对比。");
    const binding = JSON.stringify([projectId, shotId, turnId, candidateId, digest, ws.dirPath]);
    if (operation === "adopt" && (!previewToken || comparisons.get(previewToken) !== binding))
      throw new Error("候选或时间线已变化，请重新对比。");
    const plan = await prepareVideoPreservingAudio(projects, { projectId, shotId, takeId: candidateId });
    const preserved = shot.nativeAudioEnabled === false ? shot.preservedNativeAudio : plan.preserved;
    const check = () => {
      const fresh = projects.openProject(projectId);
      if (fresh.dirPath !== ws.dirPath || digest !== previewTimelineSnapshotKey(fresh, shot.episodeId)) throw new Error("分集已变化，请重新对比。");
      for (const file of [take, shot.preservedNativeAudio, original,
        ws.takes.find(t => t.id === shot.selectedSpeechTakeId), ws.takes.find(t => t.id === shot.preservedNativeAudio?.sourceTakeId),
        ws.takes.find(t => t.id === turn?.attachedFrame?.takeId)]) {
        if (file && (!file.mediaSha256 || hashConfinedFile(ws.dirPath, file.mediaPath) !== file.mediaSha256))
          throw new Error("素材内容已变化，请重新核对。");
      }
    };
    check();
    if (!plan.verifiedDurationSec) throw new Error("无法核验候选时长。");
    if (operation === "adopt") {
      const workspace = acceptShotFeedbackAiTurn(projects, input, {
        takeId: candidateId, verifiedDurationSec: plan.verifiedDurationSec, preserved, digest,
      });
      comparisons.delete(previewToken!);
      return { ok: true, workspace, message: "已采纳提案和候选画面，保留原声及剪点。" };
    }
    const candidateWorkspace = {
      ...ws,
      shots: ws.shots.map(s => s.id === shotId ? { ...s, selectedVideoTakeId: candidateId,
        nativeAudioEnabled: false, preservedNativeAudio: preserved ?? null } : s),
      takes: ws.takes.map(t => t.shotId === shotId && t.kind === "video" ? { ...t, isSelected: t.id === candidateId } : t),
    };
    const preview = await renderSeamEpisodeComparison({ workspace: ws, candidateWorkspace, projectDir: ws.dirPath, episodeId: shot.episodeId });
    if (!preview.ok) return { ok: false, message: preview.message };
    check();
    if (directPreview) return { ok: true, preview, message: preview.message };
    const token = randomUUID();
    if (comparisons.size >= 64) comparisons.delete(comparisons.keys().next().value!);
    comparisons.set(token, binding);
    return { ok: true, preview, previewToken: token, message: preview.message +
      (preview.candidateSubtitleTrackPaused ? " 字幕轨已过期，需复核。" : "") };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : "镜头操作失败" };
  }
}
