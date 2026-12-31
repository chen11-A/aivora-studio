import { canonicalJson } from "../core/json";
import { compileCurrentOverlay } from "../core/overlay-state";
import type { ProjectContent } from "../core/types";
import { compileTimeline, type TimelineDocument, type WindowEdit } from "../timeline";

type Check = { blocked?: string; preserveStill?: WindowEdit["preserveStill"] };

/** A single placement may keep only an already-bound, static V2 wholly
 * outside the replacement. Check the master clock, never a take-local PTS. */
export function singleWindowOverlay(content: ProjectContent<TimelineDocument>, clipId: string,
  start: number, end: number): Check {
  const episode = content.production.activeEpisodeId;
  const records = content.production.episodeOverlays?.filter(r=>r.episodeId===episode);
  if (!records?.length) return {};
  try {
    const layer = compileCurrentOverlay(content);
    if (!layer || records.length!==1 || !layer.clips.length) throw Error("V2 绑定缺失或不唯一。");
    const span = compileTimeline(content.timeline).videoSpans.find(s=>s.clipId===clipId);
    if (!span || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
        start<0 || end<=start || end>span.outputFrames) throw Error("请核对解锁区间。");
    const a=span.outputStartFrame+start, b=span.outputStartFrame+end;
    const hits=layer.clips.filter(c=>c.startFrame<b && c.endFrame>a);
    if (hits.length) {
      const spans=hits.map(c=>{
        const lo=Math.max(c.startFrame,a), hi=Math.min(c.endFrame,b);
        return `${c.sha256.slice(0,12)} 主帧 [${lo}, ${hi})（片段内 [${lo-span.outputStartFrame}, ${hi-span.outputStartFrame})）`;
      });
      return {blocked:`V2 覆盖换画区间 · ${spans.join("、")}。请在「V2 画中画 / 叠加层」核对叠字位置、遮挡和两侧剪点。单窗换画只能选取与 V2 完全错开的区间。`};
    }
    if (layer.clips.some(c=>c.kind!=="still" || c.keyframes.length!==1))
      throw Error("V2 含视频或动态关键帧，单窗换画仅能保留未覆盖换画区的固定静图。");
    return {preserveStill:{reviewed:true,basis:canonicalJson({
      project:content.project.id, episode, clipId, start, end,
      timelineBasis:layer.timelineBasis, document:layer.document,
    })}};
  } catch(e) {
    const reason=e instanceof Error ? e.message : "V2 状态未知。";
    return {blocked:reason+"请在「V2 画中画 / 叠加层」核对时段和主画面绑定。"};
  }
}

export function verifySingleWindowOverlay(content: ProjectContent<TimelineDocument>,edit:WindowEdit) {
  const check=singleWindowOverlay(content,edit.clipId,edit.targetStart,edit.targetEnd);
  if(check.blocked)throw Error(check.blocked);
  if(canonicalJson(check.preserveStill??null)!==canonicalJson(edit.preserveStill??null))
    throw Error("V2 叠加轨或换画范围已变，需重新核对未覆盖区间并确认保留。");
}
