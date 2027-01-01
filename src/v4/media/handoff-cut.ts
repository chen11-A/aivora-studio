import {z} from "zod";
import type {DirectorCutPlan, DirectorVideoCut} from "./director-cut-plan";

const frame=z.number().int().nonnegative().max(100000);
const view=z.object({
  x:z.number().int().nonnegative(),y:z.number().int().nonnegative(),
  width:z.number().int().positive(),height:z.number().int().positive(),
}).strict();
export const handoffDraft=z.object({
  revealEnd:frame,reactionStart:frame,protectFrom:frame,protectTo:frame,
  riskFrom:frame.nullable(),detail:view,listener:view
}).strict();
export type HandoffDraft=z.infer<typeof handoffDraft>;
export type HandoffTrack={width:number;height:number;frames:number;fps:number};
export type HandoffSuggestion={draft?:HandoffDraft;riskFrom?:number;notes:string[]};

export function frameBox(track:HandoffTrack,zoom:number,centerX:number,centerY:number){
  const units=Math.round(track.width/16*zoom);
  const width=units*16,height=units*9;
  const pos=(c:number,limit:number,size:number)=>Math.max(0,Math.min(limit-size,Math.round(c*limit-size/2)));
  return {width,height,x:pos(centerX,track.width,width),y:pos(centerY,track.height,height)};
}

/** All segments run on the same original clock. Never hide the marked transfer
 * or touch audio, even when the two speaking windows overlap the movement. */
export function planHandoff(track:HandoffTrack,raw:unknown):{plan:DirectorCutPlan;notes:string[]} {
  const {frames,fps,width,height}=track;
  const result=handoffDraft.safeParse(raw);
  if(!result.success)throw Error("请核对取景坐标、剪点与保护帧，均需非负整数。");
  const {revealEnd:a,reactionStart:b,protectFrom,protectTo,riskFrom,detail,listener}=result.data;
  if(![width,height,frames,fps].every(x=>Number.isSafeInteger(x)&&x>0)||width*9!==height*16||
    frames>fps*60||b>frames||a>b)throw Error("请使用 16:9 的原片，两个剪点须依序落在片内。");
  if(protectFrom>=protectTo||protectTo-protectFrom<Math.ceil(fps/4)||a>protectFrom||b<protectTo)
    throw Error("交接需要一段完整的原构图。特写须在接触前结束，反应须在托住后开始。");
  if(riskFrom!==null&&(riskFrom>=frames||riskFrom<b))
    throw Error("疑点早于反应剪点。若与接触重叠，请保留原片核查，不能切掉必要动作。");
  if(!a&&b===frames)throw Error("未选取景时段，保留原片即可。");
  const source=1;
  const video:DirectorVideoCut[]=[];
  for(const crop of [detail,listener]){
    if(crop.x+crop.width>width||crop.y+crop.height>height||crop.width*9!==crop.height*16||
        crop.width<width*.4||crop.width>=width)throw Error("请将 16:9 取景框放在画内，保留至少四成宽度。");
  }
  if(a)video.push({source,start:0,end:a,role:"action",crop:detail});
  video.push({source,start:a,end:b,role:"dialogue"});
  if(b<frames)video.push({source,start:b,end:frames,role:"reaction",crop:listener});
  if(video.some(v=>v.end-v.start<Math.ceil(fps/4)))throw Error("取景不足四分之一秒。请拉开剪点或取消该段。");
  const notes=["整镜同期原声不移位。保留原构图 ["+a+", "+b+")，含标记的交接 ["+protectFrom+", "+protectTo+")。",
    "近景放大会变软。请核实交接完整、前后手别、接收者表情和画外松手是否合适。"];
  if(riskFrom!==null)notes.push("原片第 "+riskFrom+" 帧起有疑点，请对照原画确认是否已避开，取景无法补出缺失动作。");
  return {plan:{video,audio:[{source,start:0,end:frames}]},notes};
}
