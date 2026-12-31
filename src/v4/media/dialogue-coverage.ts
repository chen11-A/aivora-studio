import {audioSampleAtOrAfterTick as sample,firstNativeSample,originalSpan,type RenderPlan,type RenderSpan} from "../timeline";
import type {MediaProbe} from "./types";

export interface DialogueWindow {
  shotId:string;
  lineId:string;
  startTick:number;
  endTick:number;
}
/** Check for real participating sources, without counting music, declared ambience
 * or the padding inserted by the mixer. This is not speech recognition. */
export async function checkDialogueCoverage(plan:RenderPlan,windows:readonly DialogueWindow[],
  load:(id:string)=>Promise<{probe:MediaProbe}>){
  if(!windows.length)return;
  const intervals:{start:number;end:number;shotId?:string;lineId?:string}[]=[];
  async function include(span:RenderSpan,from:number,owner:{shotId?:string;lineId?:string}){
    const {probe}=await load(span.assetId);
    if(!probe.audio)return;
    // Mirror the mixer's sample origin, stream offset and clip length. A partial
    // tick at a rounded boundary cannot count as an audible source sample.
    const first=probe.video?Math.round((probe.audio.startTick-probe.video.startTick)/5):0;
    const placed=sample(span.timelineStartTick);
    const start=placed+Math.max(0,first-from);
    const end=Math.min(sample(span.timelineEndTick),placed+first+sample(probe.audio.durationTick)-from);
    if(start<end)intervals.push({start,end,...owner});
  }
  for(const span of plan.videoSpans){
    if(span.nativeAudio?.participation!=="native-mix"||span.nativeAudio.gain<=0)continue;
    await include(originalSpan(span),firstNativeSample(span),{shotId:span.shotId??span.clipId});
  }
  for(const span of plan.audioSpans){
    if(span.role!=="dialogue"||span.gain<=0)continue;
    const prefix="subtitle-voice:";
    const owner=span.trackId.startsWith(prefix)?{lineId:span.trackId.slice(prefix.length)}:{};
    await include(span,sample(span.sourceInTick),owner);
  }
  for(const w of windows){
    const start=sample(w.startTick),end=sample(w.endTick);
    if(start>=end||!intervals.some(i=>(i.shotId===undefined||i.shotId===w.shotId)&&
        (i.lineId===undefined||i.lineId===w.lineId)&&i.start<end&&start<i.end)){
      throw Error(`对白 ${w.shotId} / ${w.lineId} 没有实际参与的对白音轨或原声。请核对配音、静音和源裁点。`);
    }
  }
}
