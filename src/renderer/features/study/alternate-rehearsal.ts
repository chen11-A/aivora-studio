import {
  isAudioMediaPath, isImageMediaPath, isSvgPlaceholderPath, isVideoMediaPath,
  resolveActivePreservedNativeAudio, resolveActiveVisualTake, resolveEffectiveSpeechTake,
} from "@shared/media-selection";
import {
  previewTimelineSnapshotKey, rehearsalScope, type EpisodePreviewTimeline, type PreviewTimelineResult,
} from "@shared/preview-timeline";
import type { ProjectWorkspace, Shot } from "@shared/types/domain";
import { failedReview } from "../../lib/candidate-review";
import type { Purpose } from "./techniques";

export const rehearsalChoices = {
  prop: { x: 50, y: 65, cue: "把局部对准手与物件。能否看清物件来处、接触与离开？" },
  glance: { x: 50, y: 35, cue: "把局部对准眼睛。哪一版更容易看懂视线落点？" },
  reaction: { x: 50, y: 40, cue: "把局部对准人物。何时看见反应才不抢触发动作？" },
  animation: { x: 50, y: 50, cue: "把局部对准动作起点。哪个切点保留了完整的受力姿态？" },
  sound: { x: 50, y: 45, cue: "把局部对准听者。哪一版能先听见再看到声源？" },
} satisfies Record<Purpose, { x: number; y: number; cue: string }>;

export function isDetailFrame(version: "A" | "B", localTime: number, cut: number) {
  return version === "A" ? localTime >= cut : localTime < cut;
}

function localFile(path: string) {
  return !/[:?#]/u.test(path) && !path.split(/[\\/]/u).some(part => !part || part === "." || part === "..");
}

export function rehearsalSources(ws: ProjectWorkspace, shot: Shot) {
  if (!ws.episodes.some(e => e.id === shot.episodeId && e.projectId === ws.project.id) ||
      !ws.shots.some(s => s.episodeId === shot.episodeId && s.id === shot.id)) {
    throw new Error("镜头与本剧分集不一致，请重新选择。");
  }
  // The timeline can also contain preview-only fallback takes. They cannot authorize a rehearsal.
  const visual = resolveActiveVisualTake(shot, ws.takes);
  if (!visual || visual.id !== (shot.selectedVideoTakeId || shot.selectedImageTakeId)) {
    throw new Error("请先在本镜采用可用的画面。未选候选和节奏占位不能用于试排。");
  }
  if (!localFile(visual.mediaPath) || isSvgPlaceholderPath(visual.mediaPath) ||
      !(visual.kind === "video" ? isVideoMediaPath(visual.mediaPath) : isImageMediaPath(visual.mediaPath))) {
    throw new Error("请使用本剧已导入的真实图片或视频，不能用外部路径或占位画板。");
  }
  if (failedReview({ projectId: ws.project.id, shot, take: visual })) {
    throw new Error("本镜所选版本标为需返修，请先在分镜中核对。");
  }
  const { take: speech, status } = resolveEffectiveSpeechTake(shot, ws.takes, ws.assets);
  if (speech && (speech.rejected || !localFile(speech.mediaPath) || !isAudioMediaPath(speech.mediaPath))) {
    throw new Error("当前配音不可用，请核对所选本机声轨。");
  }
  const preserved = shot.audioMode === "tts_dub" ? null : resolveActivePreservedNativeAudio(shot, !!speech);
  if (preserved && (!localFile(preserved.mediaPath) ||
      !(isVideoMediaPath(preserved.mediaPath) || isAudioMediaPath(preserved.mediaPath)))) {
    throw new Error("保留原声的来源不可用，请在剪辑页核对。");
  }
  if (preserved && preserved.trimOutSec <= preserved.trimInSec) {
    throw new Error("保留原声的有效片段为空，请在剪辑页核对。");
  }
  const embedded = visual.kind === "video" && shot.nativeAudioEnabled !== false &&
    shot.audioMode !== "tts_dub" && (!speech || shot.audioMode === "ambient_plus_vo");
  const sounds = [
    speech && "配音 V" + speech.versionNumber,
    preserved && "保留原声" + (preserved.sourceVersionNumber ? " V" + preserved.sourceVersionNumber : ""),
    embedded && visual.hasAudio !== false && (visual.hasAudio ? "片内原声" : "片内音轨待核"),
  ].filter(Boolean);
  const notice = !speech && shot.audioMode !== "native_dialogue" && status.state === "stale" ?
    "原配音或保留原声与当前台词不一致，请在剪辑页核对。" : "";
  return { visual, speech, preserved, notice, silent: !sounds.length, sound: sounds.join(" + ") || "无启用的可用声轨，本次静音" };
}

export function verifiedTrialPlan(ws: ProjectWorkspace, shot: Shot, reply: PreviewTimelineResult) {
  if (!reply.ok) throw new Error(reply.message);
  if (reply.verifiedRehearsalScope !== rehearsalScope(ws, shot.episodeId, shot.id)) {
    throw new Error("没有收到本镜画面与声源的本机文件核对结果，请在新版桌面端重新确认。");
  }
  return singleShotRehearsal(ws, shot, reply.timeline);
}

export function singleShotRehearsal(ws: ProjectWorkspace, shot: Shot, timeline: EpisodePreviewTimeline) {
  if (timeline.projectId !== ws.project.id || timeline.episodeId !== shot.episodeId ||
      timeline.snapshotKey !== previewTimelineSnapshotKey(ws, shot.episodeId)) {
    throw new Error("时间轴与本剧保存版本不一致，请等保存完成后重读。");
  }
  const sources = rehearsalSources(ws, shot);
  const win = timeline.windows.find(w => w.shotId === shot.id);
  if (!win || win.visualTakeId !== sources.visual.id || win.speechTakeId !== (sources.speech?.id ?? null)) {
    throw new Error("时间轴选版或配音不一致，请核对后重读。");
  }
  if (win.visualIssue) throw new Error(win.visualIssue.message);
  const duration = win.endSec - win.startSec;
  if (!Number.isFinite(duration) || duration <= 0 ||
      (sources.visual.kind === "video" && win.lastIncludedVideoTimeSec == null)) {
    throw new Error("无法确认镜头时长或末帧，请先核对原片裁点。");
  }

  // Project audio and picture to a single clip. Do not mount any adjacent take, even for prewarming.
  // A J-cut may already have consumed a prefix of the dialogue when the picture starts.
  const elapsedSpeech = Math.min(win.startSec, Math.max(0, -(shot.audioJcutSec ?? 0)));
  const window = {
    ...win, index: 0, startSec: 0, endSec: duration, outgoingTransition: null,
    speechOffsetSec: win.speechOffsetSec + elapsedSpeech,
    spokenDurationSec: win.spokenDurationSec == null ? null : Math.max(0, win.spokenDurationSec - elapsedSpeech),
  };
  const clip: EpisodePreviewTimeline = {
    projectId: timeline.projectId, episodeId: timeline.episodeId, snapshotKey: timeline.snapshotKey,
    windows: [window], totalDurationSec: duration, cues: [],
  };
  const pivot = timeline.cues.map(c => c.endSec - win.startSec)
    .filter(at => at >= duration * 0.25 && at <= duration * 0.75)
    .sort((a, b) => Math.abs(a - duration / 2) - Math.abs(b - duration / 2))[0];
  return { clip, window, start: win.startSec, duration, pivot, sources };
}
