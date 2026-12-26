import { reviewContext } from "./candidate-review-context";
import { latestReleases, publishedUses } from "./delivery-learning";
import { computeEpisodeExportSnapshotDigest } from "./studio-truth";
import { sourceWindows, type SourceSpan } from "./retake-credit";
import { resolveShotTrimWindow } from "./media-selection";
import type { DeliveryUsage } from "./types/delivery-usage";
import type { ProjectWorkspace, Take } from "./types/domain";
import type { ActionAttempt } from "./types/candidate-video-review";

type Clip = DeliveryUsage[number];
type Takes = ReadonlyMap<string, Take>;

// Only the timing and review references enter the journal. Do not record comments,
// viewing choices or raw footage. A clear interval still does not prove legibility.
export function recordEditEvidence(projectId: string, byId: Takes, index: number,
  shots: {startSec:number; endSec:number}[], black: {start:number; end:number}[], clip: Clip): Clip {
  let clearStart = Math.max(clip.start, shots[index-1]?.endSec ?? clip.start);
  let clearEnd = Math.min(clip.end, shots[index+1]?.startSec ?? clip.end, clip.start + (clip.to-clip.from)/clip.rate);
  for (const gap of black) {
    if (gap.end <= clearStart || gap.start >= clearEnd) continue;
    if (gap.start <= clearStart) clearStart = gap.end;
    else clearEnd = gap.start;
  }
  const sources = sourceWindows(projectId,clip,byId);
  const reviews = [...new Set([clip.takeId,...sources.map(s => s.source)])].flatMap(takeId => {
    const t = byId.get(takeId), r = t?.candidateReview;
    return t?.mediaSha256 && r && r.takeId === takeId && r.mediaSha256 === t.mediaSha256 &&
      r.projectId === projectId && r.shotId === clip.shotId && t.shotId === clip.shotId
      ? [{takeId,hash:t.mediaSha256,revision:r.revision}] : [];
  });
  return {...clip, evidence:{clearStart,clearEnd:Math.max(clearStart,clearEnd),reviews}};
}

export function contribution(a: ActionAttempt, spans: SourceSpan[], clip: Clip) {
  if (a.outcome !== "完成") return "无完成证据";
  const range = clip.evidence;
  if (!range || clip.rate <= 0) return "范围待核";
  // Never union discontinuous intervals, even from the same master.
  const left = spans.find(s => s.from <= a.start + 1e-6 && s.to + 1e-6 >= a.end);
  if (!left) return spans.some(s => s.to > a.start && s.from < a.end) ? "动作被截断" : "未用此段";
  const at = (source: number) => left.start + (source-left.from)/clip.rate;
  if (at(a.start) < range.clearStart-1e-6 || at(a.end) > range.clearEnd+1e-6) return "转场或裁点待核";
  if (a.pauseFrom === undefined) return "连续动作入片";
  return left.from <= a.pauseFrom+1e-6 && at(a.pauseFrom) >= range.clearStart-1e-6
    ? "动作和停顿均入片" : "动作入片，停顿未完整保留";
}

export function performanceUse(ws: ProjectWorkspace) {
  const release = publishedUses(ws);
  const live = new Set(latestReleases(ws).filter(({record,episodeId,issue}) =>
    !issue && !!record.usage?.some(u => u.evidence?.reviews.length) &&
    computeEpisodeExportSnapshotDigest(ws,episodeId) === record.snapshotDigest).map(r => r.record.id));
  const takes = new Map(ws.takes.map(t => [t.id,t]));
  const shots = new Map(ws.shots.map(s => [s.id,s]));
  const parts = new Map<string, SourceSpan[]>();
  for (const { item } of release.values()) {
    const spans = sourceWindows(ws.project.id,item,takes);
    for (const s of spans) {
      const list = parts.get(s.source) ?? [];
      list.push(s);
      parts.set(s.source,list);
    }
  }
  return ws.takes.flatMap(t => {
    const shot = shots.get(t.shotId);
    const review = t.candidateReview, v = review?.verdict;
    if (!shot || t.kind !== "video" || !review || !v || !(v.attempts?.length || v.viewing) ||
        review.shotId !== shot.id || review.episodeId !== shot.episodeId || review.projectId !== ws.project.id ||
        review.takeId !== t.id || t.mediaSha256 !== review.mediaSha256) return [];
    const rec = release.get(shot.id);
    const u = rec?.episodeId === shot.episodeId ? rec.item : undefined;
    const output = u && takes.get(u.takeId);
    const direct = u?.takeId === t.id;
    const spans = u && direct ? [{source:t.id,from:u.from,to:u.to,start:u.start,end:u.end}] : parts.get(t.id) ?? [];
    const recorded = u?.evidence?.reviews.some(r => r.takeId === t.id && r.hash === t.mediaSha256 && r.revision === review.revision);
    const trim = resolveShotTrimWindow(shot);
    const current = !!u && !!rec && live.has(rec.record) && !!output &&
      output.id === shot.selectedVideoTakeId && output.mediaSha256 === u.hash &&
      !output?.rejected && !output?.candidateReview?.blocked && !t.rejected &&
      u.from === trim.trimInSec && u.to === trim.trimOutSec && u.rate === trim.playbackRate &&
      u.freeze === trim.freezeTailSec && reviewContext({projectId:ws.project.id,shot,take:t}).stamp === v.stamp;
    const attempts = (v.attempts ?? []).map(a => {
      const permit = a.localUse;
      const limited = review.blocked && (direct || !permit ||
        spans.some(s => s.from < permit.from-1e-6 || s.to > permit.to+1e-6));
      const status = !u ? "无可核交付" : !spans.length ? "无匹配来源" : !recorded ? "审片记录待核" :
        !current ? "历史交付，当前剪辑已变" : limited ? "未覆盖许可范围" :
          contribution(a,spans,u);
      return { a, status };
    });
    const order = v.viewing?.order.map(o => {
      const peer = takes.get(o.takeId);
      return peer?.shotId === shot.id && peer.mediaSha256 === o.hash ? "V"+peer.versionNumber : "旧版待核";
    }).join(" → ");
    return [{take:t.id, title:shot.title, version:t.versionNumber, attempts, order,
      reason:v.viewing?.reason, selected:shot.selectedVideoTakeId===t.id, rejected:t.rejected || review.blocked}];
  });
}
