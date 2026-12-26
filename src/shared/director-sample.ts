import { sampleRisksForShot } from "./creative-risks";
import { deliverySelectionIssue } from "./delivery-selection";
import { isSvgPlaceholderPath, isRhythmPath, resolveActivePreservedNativeAudio,
  resolveActiveVisualTake, resolveEffectiveSpeechTake } from "./media-selection";
import type { ProjectWorkspace, Shot } from "./types/domain";
import type { SampleCoverage } from "./types/creative-decision";

export function sampleInputs(ws: ProjectWorkspace, shot: Shot) {
  const visual = resolveActiveVisualTake(shot, ws.takes);
  const ready = !!visual?.mediaSha256 && !visual.candidateReview?.blocked && !isSvgPlaceholderPath(visual.mediaPath);
  const speech = resolveEffectiveSpeechTake(shot, ws.takes, ws.assets);
  const preserved = resolveActivePreservedNativeAudio(shot, !!speech.take);
  const native = shot.audioMode === "native_dialogue" && shot.nativeAudioEnabled !== false &&
    visual?.kind === "video" && visual.hasAudio === true;
  const needsVoice = !!(shot.dialogue.trim() || shot.dialogueTurns?.length);
  const dub = !!speech.take?.mediaSha256 && !speech.take.rejected && speech.status.state === "ready";
  const voiceGap = needsVoice && !native && !preserved?.capturedDialogue.trim() && !dub;
  const lipsRequired = !!shot.lipsyncRequired && needsVoice;
  const candidate = !ready && ws.takes.some(t => t.shotId === shot.id && !t.rejected && !t.candidateReview?.blocked && t.mediaSha256 &&
    (t.kind === "image" || t.kind === "video") && !isRhythmPath(t.mediaPath) && !isSvgPlaceholderPath(t.mediaPath));
  const lipIssue = !lipsRequired ? null :
    !ready || visual?.kind !== "video" ? "口型缺已采用的正式视频" :
    preserved?.capturedDialogue.trim() ? "保留原声需另核与本片口型关系" :
    !native && !dub ? "口型缺同片原声或有效配音依据" :
    deliverySelectionIssue(ws, shot.dialogue.trim() ? shot : {
      ...shot, dialogue: shot.dialogueTurns?.map(turn => turn.text).join(" ") || "对白",
    }, true);
  return { shot, ready, candidate, voiceGap, lipsRequired, lipIssue };
}

export type SampleOrder = {
  cents?: number;
  order: boolean;
  skip?: string;
};

// Same ordered IDs as storage. A superset or a partial overlap is a different decision.
export function latestRanges(coverage: readonly SampleCoverage[]) {
  const seen = new Set<string>();
  return [...coverage].sort((a, b) => b.revision - a.revision).filter(c => {
    const key = JSON.stringify(c.shotIds);
    if (!c.shotIds.length || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function returnedRanges(shots: Shot[], coverage: SampleCoverage[]) {
  return latestRanges(coverage).filter(c => c.status === "returned").map(c => {
    const start = shots.findIndex(s => s.id === c.shotIds[0]);
    const contiguous = start >= 0 && c.shotIds.every((id, i) => shots[start + i]?.id === id);
    const labels = c.shotIds.map(id => {
      const shot = shots.find(s => s.id === id);
      return shot ? String(shot.orderIndex + 1) : "缺镜";
    });
    return { revision: c.revision, shotIds: c.shotIds, contiguous, label: labels.join(" → "), note: c.note };
  });
}

// Compare only the center shot, never submit adjacent context as part of a sample.
export function suggestSample(shots: Shot[], ws: ProjectWorkspace, coverage: SampleCoverage[],
  orders?: ReadonlyMap<string, SampleOrder>) {
  const states = shots.map((shot, i) => {
    const input = sampleInputs(ws, shot);
    const risks = sampleRisksForShot(shot, shots[i - 1]);
    if (input.voiceGap) risks.push("缺有效对白");
    if (input.lipsRequired) risks.push(input.lipIssue || "口型逐帧复核");
    return { ...input, risks };
  });
  const current = latestRanges(coverage);
  const returnedIds = new Set(current.filter(c => c.status === "returned").flatMap(c => c.shotIds));
  const accepted = current.filter(c => c.status === "accepted");
  const prior = new Set(accepted.flatMap(c => c.risks));
  const ranked = states.map(({ shot, risks }, i) => {
    const context = states.slice(Math.max(0, i - 1), i + 2);
    const covered = !context.some(s => s.voiceGap || s.lipIssue || !s.ready) &&
      accepted.some(c => context.every(s => c.shotIds.includes(s.shot.id)));
    const unseen = risks.filter(r => !prior.has(r));
    if (context.some(s => s.lipIssue) && !unseen.some(r => r.includes("口型"))) unseen.push("相邻镜口型");
    const overlapsReturn = context.some(s => returnedIds.has(s.shot.id));
    const gaps = context.filter(s => !s.ready && !s.candidate);
    const seconds = gaps.reduce((sum, s) => sum + s.shot.durationSec, 0);
    const order = orders?.get(shot.id);
    const cost = order && !order.skip && !order.order ? 0 : order?.cents;
    return { i, risks, context, unseen, covered, overlapsReturn, gaps, seconds, cost, order };
  });
  return ranked.filter(r => !r.overlapsReturn && !r.covered && r.risks.length).sort((a, b) =>
    Number(!!a.order?.skip) - Number(!!b.order?.skip) ||
    Number(!!b.unseen.length) - Number(!!a.unseen.length) ||
    Number(a.cost === undefined) - Number(b.cost === undefined) ||
    ((a.cost ?? 0) / Math.max(a.unseen.length, 1)) - ((b.cost ?? 0) / Math.max(b.unseen.length, 1)) ||
    a.gaps.length - b.gaps.length || b.unseen.length - a.unseen.length ||
    b.risks.length - a.risks.length || a.seconds - b.seconds)[0];
}
