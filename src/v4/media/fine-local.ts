import {mkdtemp,readFile,rm} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {runMedia,LOCAL_INPUT_OPTIONS} from "./process";
import type {cutEvidence} from "./cut-evidence";
import type {FineChoice} from "./fine-solver";
import type {MediaTools} from "./types";

type Tracks=Awaited<ReturnType<typeof cutEvidence>>["tracks"];
const width=96,height=54,area=width*height;
const clip=(x:number,min:number,max:number)=>Math.max(min,Math.min(max,x));
// A non-semantic baseline only. Choose an uninterrupted stretch of lower-frame
// motion after early voice, never report detected actors or semantic success.
export function estimateMotion(data:Uint8Array,tracks:Tracks,side:"left"|"right"){
  const [prior,main]=tracks;
  if(!prior||!main||data.length!==main.frames*area||main.frames>720)
    throw Error("原片帧数不符或超过 720 帧。");
  const {frames,fps,speechStart,speechEnd}=main;
  if(speechStart===null||speechEnd===null||prior.speechEnd===null||speechStart>frames*.35||
    speechEnd>=frames*.75||speechEnd-speechStart<fps*.25)
    throw Error("缺可靠早段有声区间，本机对照不适合这组镜头。");
  const points=[];
  const stride=Math.max(1,Math.round(fps*.09));
  for(let t=stride;t<frames;t++){
    let sum=0,sx=0,sy=0,changed=0;
    const start=t*area,prev=(t-stride)*area;
    for(let i=0;i<area;i++){
      const x=(i%width+.5)/width,y=(Math.floor(i/width)+.5)/height;
      const diff=Math.abs(data[start+i]!-data[prev+i]!);
      if(diff>32)changed++;
      if(y<.38||y>.96||x<.06||x>.94)continue;
      const w=Math.max(0,diff-12)*(y+.2);
      sum+=w;sx+=w*x;sy+=w*y;
    }
    if(changed>area*.5)throw Error("原片疑有切镜或大幅变光，不能按稳定机位自动试排。");
    points.push({t,energy:sum/area,x:sum?sx/sum:.5,y:sum?sy/sum:.5});
  }
  const startLimit=Math.max(0,speechEnd-Math.floor(fps/4)+1);
  const eligible=points.filter(p=>p.t>=startLimit);
  const mass=eligible.reduce((s,p)=>s+p.energy,0);
  if(!eligible.length||mass/eligible.length<.35)throw Error("未见足够的画面变化，不虚构动作窗。");
  let cumulative=0;
  const end=eligible.find(p=>(cumulative+=p.energy)>=mass*.9)!.t;
  const selected=eligible.filter(p=>p.t<=end);
  const mean=(key:"x"|"y")=>selected.reduce((s,p)=>s+p.energy*p[key],0)/cumulative;
  const x=mean("x"),y=mean("y");
  const choice:FineChoice={
    strategy:"reorder",actionStart:startLimit,actionEnd:end+1,reactionStart:prior.speechEnd,reactionEnd:prior.frames,
    dialogueStart:speechStart,dialogueEnd:speechEnd,reactionX:side==="right"?.26:.74,
    faceX:side==="right"?.7:.3,actionX:clip(x,.15,.85),objectY:clip(y,.45,.9),
  };
  const notes=[
    "本机对照只用机位文字、画面差分与原声能量。人物与物件未识别，先看动作再听对白仅作试排。",
    "后镜下方运动累计 90% 在原片帧 "+end+"，运动中心约 "+Math.round(x*100)+"% × "+Math.round(y*100)+"%。",
    "按导演计划的画"+(side==="right"?"右":"左")+"说话人取近景，另一侧取反应。需看片确认位置。",
  ];
  return {choice,notes,points};
}
export async function localChoice(tools:MediaTools,path:string,tracks:Tracks,camera:string){
  if(tracks[1]!.frames>720)throw Error("本机对照每镜最多 720 帧。");
  const side=/画(左|右)/u.exec(camera)?.[1];
  if(!side)throw Error("本镜没有明确的画左或画右提示，需先核对机位。");
  const dir=await mkdtemp(join(tmpdir(),"director-motion-"));
  try{
    const output=join(dir,"motion.gray");
    await runMedia(tools.ffmpegPath,["-nostdin","-v","error","-xerror","-n",...LOCAL_INPUT_OPTIONS,
      "-noautorotate","-i",path,"-map","0:v:0","-vf","scale=96:54:flags=area","-fps_mode","passthrough",
      "-frames:v","721","-pix_fmt","gray","-f","rawvideo",output]);
    return estimateMotion(await readFile(output),tracks,side==="右"?"right":"left");
  }finally{await rm(dir,{recursive:true,force:true});}
}
