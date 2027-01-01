import { canonicalJson } from "../core/json";
import { compileCurrentOverlay } from "../core/overlay-state";
import { currentAssetCandidates, plannedReferencesCurrent, currentDirectorProposal } from "../film/validation";
import { compileSubtitles } from "../subtitles/compile";
import { assertWindowSourceAllowed, compileTimeline, isRetimed } from "../timeline";
import type { Snapshot } from "./contracts";
import { finePairs } from "./fine-sources";

type Pair = ReturnType<typeof finePairs>[number];
type Source = NonNullable<Pair["previous"]["source"]>;
export interface FineLead { source: Source; selected: boolean; note: string }

/** Local viewing only. Review, billing and any borrowed reaction retain their
 * original sources. The host still verifies the file and probes its own clock. */
export function fineLead(snapshot: Snapshot, pair: Pair): FineLead {
  const current = finePairs(snapshot).find(p => p.current.shot.id === pair.current.shot.id);
  const original = current?.previous.source;
  if (!original || current.problem || !pair.previous.source || !pair.current.source ||
      canonicalJson([original, current.current.source]) !== canonicalJson([pair.previous.source, pair.current.source]))
    throw Error("相邻原片或拍摄计划已变化，请重新读取。");

  const fallback = (reason: string): FineLead => ({
    source: original, selected: false,
    note: reason + "。本次连看已回退到前镜原片 " + original.sha256.slice(0, 12) + "，请在整集预览核对实际剪点。",
  });
  const { film, production, assets } = snapshot;
  const { activeEpisodeId: episode, takes, takeSelections } = production;
  const shot = current.previous.shot;
  const proposal = currentDirectorProposal(film);
  if (!episode || !proposal || !snapshot.episodes.some(e => e.id === episode) ||
      ![shot, current.current.shot].every(s => snapshot.shots.some(x => x.id === s.id && x.sceneId === s.sceneId)))
    return fallback("当前分集或镜头归属不明");
  const selected = takeSelections.filter(s => s.shotId === shot.id);
  if (selected.length !== 1 || !selected[0]?.takeId) return fallback("前镜尚无唯一采用版");
  let plan;
  try { plan = compileTimeline(snapshot.timeline); }
  catch { return fallback("前镜所在时间线的剪点或声音归属异常"); }
  const spans = plan.videoSpans.filter(s => (s.shotId ?? s.clipId) === shot.id);
  const span = spans[0];
  if (!span || spans.length !== 1) return fallback("前镜缺失或已分段");
  const nextId = current.current.shot.id;
  const next = plan.videoSpans.find(s => (s.shotId ?? s.clipId) === nextId);
  if (next ? next.timelineStartTick !== span.timelineEndTick :
      span !== plan.videoSpans.at(-1) || takeSelections.some(s => s.shotId === nextId && s.takeId))
    return fallback("前镜与本镜在时间线上未直接相接");
  if (plan.transitions.some(t => t.leftClipId === span.clipId || t.rightClipId === span.clipId))
    return fallback("前镜含转场");
  if (isRetimed(span.retime)) return fallback("前镜已变速或定格");
  if (span.lockedSource) return fallback("前镜已保声换画，无法从单个文件还原原声");
  const overlaps = (start: number, end: number) => start < span.timelineEndTick && end > span.timelineStartTick;
  if (span.nativeAudio?.gain !== 1 ||
      plan.audioSpans.some(a => a.gain > 0 && overlaps(a.timelineStartTick, a.timelineEndTick)))
    return fallback("前镜原声已静音、调节或叠加独立音轨");
  try {
    if (production.episodeOverlays.filter(o => o.episodeId === episode).length > 1 ||
        compileCurrentOverlay(snapshot)?.document.clips.some(c => overlaps(c.timelineStartTick, c.timelineEndTick)))
      return fallback("前镜含画面叠层");
  } catch { return fallback("前镜叠层依据待核"); }
  try {
    const docs = production.subtitleDocuments.filter(d => d.episodeId === episode);
    if (docs.length > 1 || docs.some(d => compileSubtitles(d.document, plan).cues.some(c => overlaps(c.startTick, c.endTick))))
      return fallback("前镜含字幕");
  } catch { return fallback("前镜字幕依据待核"); }

  const candidates = takes.filter(t => t.id === selected[0]!.takeId);
  const take = candidates[0];
  if (!take || candidates.length !== 1 || take.id !== span.takeId || span.shotId !== shot.id ||
      take.shotId !== shot.id || take.assetId !== span.assetId || take.group || take.staleReason || take.stageGuide ||
      take.proposalId !== proposal.id || take.scriptRevision !== film.scriptRevision || take.outlineId !== proposal.outlineId)
    return fallback("前镜采用记录、候选归属或拍摄版本不一致");
  const refs = currentAssetCandidates(film);
  if (!plannedReferencesCurrent(film, proposal, shot.id) ||
      take.referenceCandidateIds.some(id => !refs.some(c => c.id === id && shot.referenceEntityIds.includes(c.entityId))))
    return fallback("前镜候选的参考素材已变化");
  const files = assets.filter(a => a.id === take.assetId);
  const file = files[0];
  if (!file || files.length !== 1 || file.kind !== "video" || !/^[a-f0-9]{64}$/.test(file.sha256) ||
      !Number.isSafeInteger(file.byteLength) || file.byteLength <= 0 || file.relativePath !== "media/" + file.sha256 + ".media")
    return fallback("前镜素材身份或工程路径不符");
  if (take.sourceInTick !== 0 || take.sourceOutTick !== file.durationTick || take.sourceOutTick !== shot.durationTick ||
      take.sourceInTick !== span.sourceInTick || take.sourceOutTick !== span.sourceOutTick)
    return fallback("前镜已裁切或与计划时长不同");
  try { assertWindowSourceAllowed(film.revisionCards, take, assets, takes); }
  catch { return fallback("前镜候选已失效或有未撤回的否决"); }
  return {
    selected: true,
    source: { shotId: shot.id, takeId: take.id, sha256: file.sha256, relativePath: file.relativePath,
      sourceInTick: span.sourceInTick, sourceOutTick: span.sourceOutTick },
    note: "本机连看采用时间线前镜 " + file.sha256.slice(0, 12) + "，本镜为试剪。仅核对这两段。",
  };
}
