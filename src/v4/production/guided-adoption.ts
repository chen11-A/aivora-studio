import {createHash} from "node:crypto";
import {compileTimeline,frameToTick,isRetimed,videoDurationTick,type TimelineDocument,type TimelineClip} from "../timeline";
import {assertAppliedSubtitleVoices,compileSubtitles,type SubtitleDocument,type SubtitleLine,type MeasuredVoiceAsset} from "../subtitles";
import type {DirectorLine} from "../film";
import type {ShotTake} from "./types";

type GuidedTake=Pick<ShotTake,"id"|"shotId"|"assetId"|"sourceInTick"|"sourceOutTick"|"stageGuide">;

function replacement(timeline:TimelineDocument,take:GuidedTake):{timeline:TimelineDocument;prior:TimelineClip} {
  const guide=take.stageGuide;
  const track=timeline.tracks.find(t=>t.kind==="video");
  const clips=track?.clips.filter(c=>(c.shotId??c.id)===take.shotId)??[];
  const prior=clips[0];
  const rate=timeline.frameRate;
  if(!guide||!track||clips.length!==1||!prior||
      prior.timelineStartTick!==frameToTick(guide.range.startFrame,rate)||
      videoDurationTick(prior,rate)!==frameToTick(guide.range.endFrame-guide.range.startFrame,rate)||
      take.sourceOutTick-take.sourceInTick!==videoDurationTick(prior,rate)){
    throw Error("控制回片与当前单片段剪辑区间不一致，不移动剪点或重组镜头。");
  }
  if(prior.transitionIn)throw Error("控制回片没有入点前的转场素材，不更改原叠化。");
  // The guide sampled the edited presentation; do not apply the source retiming twice.
  const next={...prior,assetId:take.assetId,takeId:take.id,sourceInTick:take.sourceInTick,sourceOutTick:take.sourceOutTick};
  delete next.retime;
  return {timeline:{...timeline,tracks:timeline.tracks.map(t=>t!==track?t:{...t,clips:t.clips.map(c=>c!==prior?c:next)})},prior};
}

/** Only complete 1× current source anchors may be moved to the identical presentation
 * window of this exact guided replacement. Retain all recorded language variants and actual
 * voice source ranges. New line identity prevents old ASR/word approval from becoming current.
 * The caller commits the picture, selection and returned subtitle document together.
 */
export function prepareGuidedAdoption(original:TimelineDocument,document:SubtitleDocument|undefined,
 take:GuidedTake,plannedLines:readonly DirectorLine[],assets:readonly MeasuredVoiceAsset[],reviewed:boolean){
  assertAppliedSubtitleVoices(original,document,assets);
  const {timeline:picture,prior}=replacement(original,take);
  const before=compileTimeline(original),after=compileTimeline(picture);
  const affected=document?.lines.filter(line=>line.shotId===take.shotId&&
    line.originClipId===(prior.originClipId??prior.id)&&line.videoAssetId===prior.assetId&&
    (line.takeId===undefined||line.takeId===prior.takeId))??[];
  if(!affected.length){
    assertAppliedSubtitleVoices(picture,document,assets);
    return {timeline:picture,document};
  }
  if(!reviewed)throw Error("当前回片会改变已定位字幕或配音的素材，请明确确认重新定位后再采用；原剪辑未改动。");
  if(!document||isRetimed(prior.retime)||
     before.transitions.some(t=>t.leftClipId===prior.id||t.rightClipId===prior.id)){
    throw Error("字幕所在镜头存在变速、定格或叠化，不能无损自动重定位；原剪辑保留。");
  }
  const ids=new Map<string,string>();
  const lines=document.lines.map(line=>{
    if(!affected.includes(line))return line;
    if(!plannedLines.some(l=>l.beatId===line.beatId&&l.text===line.sourceText)||
      line.sourceInTick<prior.sourceInTick||line.sourceOutTick>prior.sourceOutTick||
      !line.variants.length)throw Error("当前字幕的原文台词或完整源区间无法核实，不能重定位。");
    const start=prior.timelineStartTick+line.sourceInTick-prior.sourceInTick;
    const end=prior.timelineStartTick+line.sourceOutTick-prior.sourceInTick;
    // Deterministic new identity is required for redo. Old document/evidence remain in history.
    const id="guided-line-"+createHash("sha256").update(JSON.stringify([line.id,take.id])).digest("hex");
    ids.set(line.id,id);
    const relocated:SubtitleLine={...line,id,takeId:take.id,videoAssetId:take.assetId,
      sourceInTick:take.sourceInTick+start-prior.timelineStartTick,sourceOutTick:take.sourceInTick+end-prior.timelineStartTick};
    // Verify every recorded language against the exact old/new presentation interval, not text length.
    for(const variant of line.variants){
      const cue=(entry:SubtitleLine,plan:typeof before)=>{
        const compiled=compileSubtitles({version:1,language:variant.language,lines:[entry]},plan);
        if(compiled.issues.some(i=>i.severity==="error")||compiled.cues.length!==1)throw Error("字幕没有唯一完整可显示区间");
        return compiled.cues[0]!;
      };
      for(const [entry,plan] of [[line,before],[relocated,after]] as const){
        const current=cue(entry,plan);
        if(current.startTick!==start||current.endTick!==end||current.sourceInTick!==entry.sourceInTick||
           current.sourceOutTick!==entry.sourceOutTick||current.text!==variant.text){
          throw Error("新旧字幕时间或原文不一致，不能重定位。");
        }
      }
    }
    return relocated;
  });
  const next:SubtitleDocument={...document,lines,
    ...(document.wordHighlightApprovals?{wordHighlightApprovals:document.wordHighlightApprovals.filter(approval=>!ids.has(approval.lineId))}:{})};
  const trackIds=new Map([...ids].map(([oldId,newId])=>["subtitle-voice:"+oldId,newId]));
  // Exact same approved PCM placement, role and gain. Change only the derived track/clip IDs.
  const timeline:TimelineDocument={...picture,tracks:picture.tracks.map(track=>{
    const id=track.kind==="audio"?trackIds.get(track.id):undefined;
    return id?{...track,id:"subtitle-voice:"+id,clips:track.clips.map(clip=>({...clip,id:"subtitle-voice-clip:"+id}))}:track;
  })};
  const validated=compileTimeline(timeline);
  const currentSubtitles=compileSubtitles(next,validated);
  if(currentSubtitles.issues.some(i=>i.severity==="error"))throw Error("重定位后字幕计划存在错误，原剪辑未修改。");
  assertAppliedSubtitleVoices(timeline,next,assets);
  return {timeline,document:next};
}
