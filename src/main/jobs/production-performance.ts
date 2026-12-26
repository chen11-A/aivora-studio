import { audienceCues } from "../../shared/audience-cues";
import { authorizedAttempts, reusableAttempts } from "../../shared/attempt-review";
import { reviewContext } from "../../shared/candidate-review-context";
import { failedDeliveryReview } from "../../shared/media-selection";
import type { Shot, Take } from "../../shared/types/domain";

// Use the same reviewed intervals as the local trial tool. This is a list for
// inspection, not an assertion of frame coverage or a new generation input.
export function performanceBrief(projectId:string, shot:Shot, takes:Take[], active:Take|null|undefined) {
  const sheet = shot.performanceSheet;
  const fixed = audienceCues(shot);
  const choices = sheet?.allowedChanges?.map(c => c.summary).filter(Boolean) ?? [];
  const questions:string[] = [];
  const gaps:string[] = [];
  const sources:string[] = [];
  const seen = new Set<string>();
  if (active && failedDeliveryReview(active)) questions.push("采用版仍需返修，请复核或改选底片。");
  for (const t of takes) {
    if (t.kind !== "video" || t.rejected || t.shotId !== shot.id) continue;
    const r = t.candidateReview, v = r?.verdict;
    if (!r || !v || r.takeId !== t.id || r.projectId !== projectId || r.shotId !== shot.id ||
        r.episodeId !== shot.episodeId || !t.mediaSha256 || r.mediaSha256 !== t.mediaSha256) continue;
    const context = reviewContext({projectId,shot,take:t});
    if (v.stamp !== context.stamp || v.marks.length !== context.beats.length) {
      if (r.blocked || t.id === active?.id) questions.push("V"+t.versionNumber+" 审片依据已变，先复看。");
      continue;
    }
    const eligible = r.blocked ? authorizedAttempts(projectId,shot,t) : reusableAttempts(projectId,shot,t);
    for (const a of eligible) {
      if (t.id === active?.id || t.mediaSha256 === active?.mediaSha256) continue;
      const key = JSON.stringify([t.mediaSha256,a.start,a.end,a.action]);
      if (seen.has(key)) continue;
      seen.add(key);
      sources.push("V"+t.versionNumber+" · "+a.action+" "+a.start+"–"+a.end+" 秒"+(a.localUse?"（仅另批范围）":""));
      if (a.pauseFrom != null && a.pauseChoice === "待比较") questions.push("V"+t.versionNumber+" 的停顿是否保留？先做原速同声试排。");
    }
    v.marks.forEach((m,i) => {
      if (m === "fail") gaps.push("V"+t.versionNumber+" 第"+(i+1)+"拍 · "+context.beats[i]!.action);
    });
  }
  if (sheet?.profile === "hand_object_contact" && !fixed.length)
    questions.push("本镜只需交代动作，还是同时要读清内容？请先在表演单标明。");
  if (sources.length) questions.push("先核对动作、原声和可见区间。若已有可用画面，暂缓新增生成。");
  return {fixed, choices, gaps, sources, questions:[...new Set(questions)]};
}
