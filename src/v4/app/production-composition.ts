import { compileCurrentOverlay, type ProjectSnapshot } from "../core";
import { compileTimeline, type TimelineDocument } from "../timeline";
import { assertAppliedSubtitleVoices, compileSubtitles } from "../subtitles";
import type {StoredSpeechEvidence} from "../core/speech-state";
import {prepareWordHighlights} from "./word-highlight";
import type { MediaRenderOptions } from "../media";
import {currentDirectorProposal} from "../film";

/** One production render preparation for desktop and MCP. The caller chooses
 * the exact project revision and verifies the returned referenced assets. */
export function prepareProductionComposition(snapshot: ProjectSnapshot<TimelineDocument>, settings: {
  delivery?:boolean;
  subtitleFontPath?: string; normalizeAudio?: boolean; validateAppliedVoice?: boolean; speechEvidence?: readonly StoredSpeechEvidence[];
}) {
  const plan = compileTimeline(snapshot.timeline);
  if (!plan.videoSpans.length || !plan.totalFrames) throw new Error("请先采用至少一个视频镜头。");
  const overlay = compileCurrentOverlay(snapshot);
  const subtitleDocument = snapshot.production.subtitleDocuments.find(item => item.episodeId === snapshot.production.activeEpisodeId)?.document;
  if (settings.validateAppliedVoice) assertAppliedSubtitleVoices(snapshot.timeline, subtitleDocument, snapshot.assets);
  const highlights=subtitleDocument?prepareWordHighlights(subtitleDocument,compileSubtitles(subtitleDocument,plan),plan,settings.speechEvidence):undefined;
  const subtitles=highlights?.plan;
  const options: MediaRenderOptions = {};
  if(settings.delivery){
    const incomplete=subtitles?.issues.filter(i=>i.code==="missing-anchor"||i.code==="trimmed-cue")??[];
    if(incomplete.length)throw Error("交付字幕已失去源定位或被剪断，请逐句复核："+incomplete.map(i=>i.lineId).join("、"));
    const windows=[];
    for(const shot of currentDirectorProposal(snapshot.film)?.shots??[]){
      const spans=plan.videoSpans.filter(s=>(s.shotId??s.clipId)===shot.id);
      if(!spans.length)continue;
      const used=new Set<string>();
      for(const line of shot.lines){
        const anchor=subtitleDocument?.lines.find(l=>l.shotId===shot.id&&l.beatId===line.beatId&&l.sourceText===line.text&&!used.has(l.id));
        const cue=anchor&&subtitles?.cues.find(c=>c.lineId===anchor.id);
        if(anchor)used.add(anchor.id);
        // No subtitle document means native/independent audio still needs a source.
        // An authored document, even if emptied, must account for every planned line.
        if(!cue&&subtitleDocument)throw Error("对白缺少对应字幕，请核对 "+shot.title+" · "+line.beatId);
        windows.push({shotId:shot.id,lineId:cue?.lineId??line.beatId,
          startTick:cue?.startTick??spans[0]!.timelineStartTick,endTick:cue?.endTick??spans.at(-1)!.timelineEndTick});
      }
    }
    if(windows.length)options.dialogueWindows=windows;
  }
  if (overlay?.clips.length) options.overlay = overlay;
  if (subtitles?.issues.some(issue => issue.severity === "error")) throw new Error("字幕语种或时序有错误，先修正。");
  if (subtitles?.cues.length) {
    if (!settings.subtitleFontPath) throw new Error("字幕字体未配置。");
    options.subtitles = { plan: subtitles, fontPath: settings.subtitleFontPath, fontName: "Noto Sans CJK SC" };
  }
  if (settings.normalizeAudio) options.loudness = { targetLufs: -16, truePeakDb: -1.5, lra: 11 };
  const assetIds = [...new Set([...plan.videoSpans, ...plan.audioSpans, ...(overlay?.clips ?? [])].map(span => span.assetId)
    .concat(plan.videoSpans.flatMap(s=>s.lockedSource?[s.lockedSource.assetId]:[])))];
  return { plan, overlay, subtitles, options, assetIds, subtitleNotes:highlights?.notes??[] };
}
