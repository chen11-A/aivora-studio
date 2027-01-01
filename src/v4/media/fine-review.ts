import {ActionVoiceConflict,solveFine,type FineChoice} from "./fine-solver";
import type {localChoice} from "./fine-local";

type Measure=Awaited<ReturnType<typeof localChoice>>;
type Advice=FineChoice&{observations:readonly {frameId:string}[]};
type Tracks=Parameters<typeof solveFine>[0]["tracks"];
type Frame={source:number;id:string;frame:number};

// A visual opinion can name the start and the result but give the dialogue
// range as its action range. Only attempt a second solve when the observed
// frames bracket a measured change followed by a quiet hold. Neither the
// original opinion nor the quarter-second overlap limit is changed.
export async function solveReviewed(tracks:Tracks,advice:Advice,images:readonly Frame[],
  measure:()=>Promise<Pick<Measure,"points">>){
  try{return solveFine({tracks,choice:advice});}
  catch(error){
    if(!(error instanceof ActionVoiceConflict))throw error;
    const cur=tracks[1]!,{fps,speechEnd}=cur;
    if(speechEnd===null||cur.speechStart===null||tracks[0]!.speechEnd===null)throw error;
    const ids=new Set(advice.observations.map(o=>o.frameId));
    const observed=images.filter(i=>i.source===1&&ids.has(i.id)).map(i=>i.frame).sort((a,b)=>a-b);
    const margin=Math.floor(fps/4);
    const start=speechEnd-margin+Math.max(1,Math.round(fps*.05));
    const reveal=observed.find(t=>t>=start-margin&&t<=start&&Math.abs(t-advice.actionEnd)<=margin);
    if(reveal===undefined)throw error;
    const {points}=await measure();
    const between=points.filter(p=>p.t>=reveal);
    const peak=between.slice(0,fps).reduce((a,b)=>a.energy>b.energy?a:b,between[0]!);
    if(!peak||peak.energy<.7||peak.t<start||peak.t-reveal>fps*.8)throw error;
    const quiet=Math.ceil(fps*.4);
    const settle=between.find((p,i)=>p.t>peak.t&&i+quiet<=between.length&&
      between.slice(i,i+quiet).every(q=>q.energy<=peak.energy*.34));
    if(!settle)throw error;
    const result=observed.find(t=>t>=settle.t&&t<=settle.t+fps*.75);
    if(result===undefined)throw error;
    const until=between.find(p=>p.t>=settle.t+quiet&&p.energy>peak.energy*.45)?.t??cur.frames;
    const end=Math.min(result+1+Math.round(fps*.16),until);
    if(end<=result||end-start<Math.ceil(fps/3))throw error;
    const onset=between.filter(p=>p.t<start+Math.ceil(fps*.16));
    const sum=onset.reduce((a,p)=>a+p.energy,0);
    if(sum<.25*onset.length||!sum)throw error;
    const mean=(axis:"x"|"y")=>onset.reduce((a,p)=>a+p[axis]*p.energy,0)/sum;
    const solved=solveFine({tracks,reduceReplay:true,choice:{...advice,actionStart:start,actionEnd:end,
      actionX:mean("x"),objectY:mean("y")}});
    const cut=solved.plan.video.find(c=>c.role==="action");
    if(!cut||cut.start!==start||cut.end<=result)throw error;
    // Keep the bottom of the source in view at first, then follow the lift.
    // When the motion is not rising prefer the uncropped source.
    const moving=between.filter(p=>p.t>=peak.t&&p.t<settle.t);
    const movesUp=moving.length>0&&moving.reduce((a,p)=>a+p.y,0)/moving.length<mean("y")-.08;
    if(cut.crop&&movesUp){
      const k=Math.floor(cur.height*.8/9);
      const width=k*16,height=k*9;
      const x=advice.faceX>.55?cur.width-width:advice.faceX<.45?0:Math.floor((cur.width-width)/2);
      const y=Math.min(cur.height-height,Math.max(0,Math.round(cur.height*mean("y")-height*.86)));
      const arrive=peak.t+Math.max(1,Math.round(fps*.08));
      if(arrive>=cut.end||arrive<=cut.start+1||mean("x")*cur.width<=x||mean("x")*cur.width>=x+width)
        throw error;
      const hold={...cut,start:arrive,crop:{x,y:0,width,height}};
      cut.crop={x,y,width,height,endY:0};
      cut.end=arrive;
      solved.plan.video=solved.plan.video.flatMap(c=>c===cut?[c,hold]:[c]);
      const dialogue=solved.plan.video.find(c=>c.role==="dialogue");
      if(!dialogue?.crop||dialogue.end!==speechEnd)throw error;
      const units=Math.floor(cur.height*.55/9);
      dialogue.crop={x:Math.round(Math.min(cur.width-units*16,Math.max(0,advice.faceX*cur.width-units*8))),
        y:0,width:units*16,height:units*9};
    }else delete cut.crop;
    solved.notes.unshift("原建议动作 ["+advice.actionStart+", "+advice.actionEnd+") 与对白过度重合，已拦截。"+
      "本机按送审帧 "+reveal+"、"+result+" 之间的运动和停留另试 ["+start+", "+end+")。"+
      "未再次送审，请核对手、物件与对白。");
    return solved;
  }
}
