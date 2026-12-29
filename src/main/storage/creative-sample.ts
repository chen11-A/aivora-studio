import { sampleInputs } from "../../shared/director-sample";
import type { CreativeDependency, CreativeScope } from "../../shared/types/creative-decision";
import type { ProjectWorkspace, Shot } from "../../shared/types/domain";
import { resolveActivePreservedNativeAudio, resolveActiveVisualTake, resolveEffectiveSpeechTake,
  resolveShotTrimWindow } from "../../shared/media-selection";
import { computeEpisodeExportSnapshotDigest } from "../../shared/studio-truth";
import type { decisionMedia } from "./creative-decision-media";

type Scope = Extract<CreativeScope, { episodeId: string }>;

export function sampleRange(scope: Scope, shots: Shot[], savedIds: string[]) {
  if (scope.throughShotId !== undefined && !scope.shotId)
    throw new Error("请先指定本集的样片起始镜。");
  const start = scope.shotId ?? savedIds[0];
  const end = scope.throughShotId ?? scope.shotId ?? savedIds[savedIds.length - 1];
  const from = shots.findIndex(s => s.id === start);
  const to = shots.findIndex(s => s.id === end);
  if (scope.shotId !== undefined && (from < 0 || to < from))
    throw new Error("样片必须按本集顺序选择起止镜。");
  if (from < 0 || to < from) return [];
  const range = shots.slice(from, to + 1);
  // Do not silently expand or shrink a recorded sample when the author edits the timeline.
  if (scope.shotId === undefined && JSON.stringify(range.map(s => s.id)) !== JSON.stringify(savedIds)) return [];
  return range;
}

export function inspectSample(ws: ProjectWorkspace, episodeId: string, range: Shot[],
  media: ReturnType<typeof decisionMedia>, dependencies: CreativeDependency[]) {
  if (!range.length) return { summary: "本集样片", body: [], blocked: "请重新指定连续样片的起止镜。" };
  const versions: string[] = [];
  let blocked: string | undefined;
  const sources = range.map(s => {
    const visual = resolveActiveVisualTake(s, ws.takes);
    const sample = media.sample(visual);
    const speech = resolveEffectiveSpeechTake(s, ws.takes, ws.assets);
    const original = resolveActivePreservedNativeAudio(s, !!speech.take);
    const track = speech.take;
    const voiceHash = track && media.read(track.mediaPath);
    const originalHash = original && media.read(original.mediaPath);
    const native = s.audioMode === "native_dialogue" && s.nativeAudioEnabled !== false &&
      visual?.kind === "video" && visual.hasAudio === true;
    const hasDialogue = native || (track && speech.status.state === "ready") || original?.capturedDialogue.trim();
    const evidence = sampleInputs(ws, s);
    const issue = sample.blocked || evidence.lipIssue ||
      (visual?.candidateReview?.blocked ? "采用版仍有待返修结论。" : undefined) ||
      (track && (!voiceHash || track.rejected || voiceHash !== track.mediaSha256?.toLowerCase()) ? "配音文件待核验。" :
        original && (!originalHash || originalHash !== original.mediaSha256.toLowerCase()) ? "保留原声文件待核验。" :
        (s.dialogue.trim() || s.dialogueTurns?.length) && !hasDialogue ? "台词缺少有效配音或可核验原声，仅可预演。" : undefined);
    if (issue) blocked ??= (s.orderIndex + 1) + " · " + s.title + " — " + issue;
    const win = resolveShotTrimWindow(s);
    versions.push((s.orderIndex + 1) + " · " + s.title + (visual ? " V" + visual.versionNumber : " 待选画面") +
      " / " + (track ? "配音 V" + track.versionNumber : native ? "原生对白" : original ? "保留原声" : "无独立配音") +
      " / " + win.effectiveDurationSec.toFixed(2) + " 秒");
    return [s.id, dependencies.find(d => d.shotId === s.id)?.basis, sample.sha, voiceHash, originalHash,
      s.speechStyle, s.performanceSheet, s.spatialBlocking, s.continuityPlan, s.visualPrompt, s.negativePrompt,
      s.videoGenMode, s.modelOverride, s.visibleTextConstraint];
  });
  const cut = computeEpisodeExportSnapshotDigest({ ...ws, shots: range }, episodeId);
  return { summary: versions.join(" → "), body: [cut, sources], blocked };
}
