import type {MediaTools} from "./types";
import {LOCAL_INPUT_OPTIONS,runMediaBuffer} from "./process";
import {frameBox,planHandoff,type HandoffSuggestion,type HandoffTrack} from "./handoff-cut";

export type Transfer={receiver:"left"|"right";item:string};
const W=320,H=180,size=W*H;
type Track=HandoffTrack & {speechStart:number|null};
export function movementDraft(bytes:Uint8Array,track:Track,transfer:Transfer):HandoffSuggestion{
  const {fps,frames,speechStart}=track;
  const notes:string[]=[];
  const refuse=(reason:string,suspect?:number)=>({...suspect===undefined?{}:{riskFrom:suspect},notes:[...notes,reason]});
  if(bytes.length!==size*frames||frames<fps*1.5||track.width*9!==track.height*16)
    return refuse("时长、帧数或画幅不支持交接试排。");
  const stride=Math.max(1,Math.round(.08*fps));
  const energy:number[]=[],light:number[]=[];
  // Only a screening signal: persistent new highlights near the lower centre
  // of a stable two-shot. Never infer an object class from luminance.
  for(let i=0;i<frames;i++){
    const base=i*size,prev=Math.max(0,i-stride)*size;
    let movement=0,changed=0,peak=0,count=0;
    for(let k=0;k<size;k++){
      const x=k%W,y=Math.floor(k/W),v=bytes[base+k]!;
      const diff=Math.abs(v-bytes[prev+k]!);
      if(diff>32)changed++;
      if(x>=.33*W&&x<=.67*W&&y>=.54*H&&y<=.87*H){
        peak=Math.max(peak,v);movement+=diff;count++;
      }
    }
    if(changed>size*.38)return refuse("实片有切镜、变光或大幅运动，未自动改变构图。");
    energy.push(movement/count);light.push(peak);
  }
  const margin=Math.ceil(fps*.25);
  const ref=Math.max(...light.slice(0,Math.floor(frames*.42)));
  const threshold=Math.max(220,ref+10);
  const riskFrom=light.findIndex((v,i)=>i>=frames*.45&&v>=threshold&&
    light.slice(i,i+stride+2).filter(x=>x>=threshold).length>=3);
  if(riskFrom<0)return refuse("未定位到新的持续高光，无法仅凭亮度判断持物是否连贯。");
  notes.push("第 "+riskFrom+" 帧附近下方中央出现新高光，请核对「"+transfer.item+"」的形状和数量。反光也可能来自手或装饰。");
  if(speechStart===null||speechStart<margin||speechStart>=frames*.5)return refuse("缺少合适的同期声起点，请手动核对首次特写的结束位置。",riskFrom);
  const b=riskFrom-Math.max(1,Math.round(.2*fps));
  const section=energy.slice(speechStart,b);
  const high=Math.max(...section),peakAt=section.lastIndexOf(high)+speechStart;
  if(b-speechStart<2*margin||frames-b<margin||high<6||peakAt>=b-stride||
    !energy.slice(b-stride,b).every(x=>x<=high*.55))
    return refuse("疑点前未找到运动放缓区间，无法确认交接可以保留。",riskFrom);
  const left=transfer.receiver==="left";
  const draft={revealEnd:speechStart,reactionStart:b,
    protectFrom:speechStart,protectTo:b,riskFrom,
    detail:frameBox(track,.5,left?.58:.42,.74),listener:frameBox(track,.625,left?.29:.71,.30)};
  try{planHandoff(track,draft);}catch{return refuse("当前取景不能保留连续交接。",riskFrom);}
  notes.push("按场面调度取画"+(left?"左":"右")+"接收者。原声起点约 "+speechStart+" 帧，运动高点 "+peakAt+" 帧，保留至 "+(b-1)+" 帧。托住、松手和身份须看片确认。");
  return {draft,notes,riskFrom};
}
export async function scanHandoff(tools:MediaTools,path:string,track:HandoffTrack,transfer:Transfer){
  if(track.frames>720||track.width*9!==track.height*16)
    return (_speechStart:number|null):HandoffSuggestion=>({notes:["本机交接分析支持 720 帧内的 16:9 实片。"]});
  const raw=await runMediaBuffer(tools.ffmpegPath,["-v","error","-nostdin","-xerror",...LOCAL_INPUT_OPTIONS,
    "-noautorotate","-i",path,"-map","0:v:0","-an","-vf","scale=320:180:flags=area,format=gray",
    "-fps_mode","passthrough","-frames:v",String(track.frames+1),"-f","rawvideo","pipe:1"],undefined,size*(track.frames+1));
  return (speechStart:number|null)=>movementDraft(raw,{...track,speechStart},transfer);
}
