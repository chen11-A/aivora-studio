import {originalSpan,type RenderPlan} from "../timeline";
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
  const intervals:{start:number;end:number}[]=[];
  for(const span of [...plan.videoSpans.filter(s=>s.nativeAudio?.participation==="native-mix"&&s.nativeAudio.gain>0).map(v=>originalSpan(v)),
    ...plan.audioSpans.filter(a=>a.role==="dialogue"&&a.gain>0)]){
    const {probe}=await load(span.assetId);
    if(!probe.audio)continue;
    const first=probe.video?probe.audio.startTick-probe.video.startTick:0;
    const start=Math.max(span.sourceInTick,first);
    const end=Math.min(span.sourceOutTick,first+probe.audio.durationTick);
    if(start<end)intervals.push({start:span.timelineStartTick+start-span.sourceInTick,end:span.timelineStartTick+end-span.sourceInTick});
  }
  for(const w of windows){
    if(!intervals.some(i=>i.start<w.endTick&&w.startTick<i.end)){
      throw Error(`对白 ${w.shotId} / ${w.lineId} 没有实际参与的对白音轨或原声。请核对配音、静音和源裁点。`);
    }
  }
}
