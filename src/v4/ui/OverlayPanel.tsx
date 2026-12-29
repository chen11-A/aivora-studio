import {useState} from "react";
import {compileOverlay,overlayTimelineBasis,sampleOverlayFrame,type OverlayClip,type OverlayDocument,type OverlayKeyframe} from "../overlay/domain";
import type {RenderPlan} from "../timeline";
import type {RevisionEdit,Snapshot} from "../app/contracts";
type Props={snapshot:Snapshot;plan:RenderPlan;frame:number;frameTick:number;selectedId:string;select(id:string):void;edit(command:RevisionEdit,description:string):void;busy:boolean;importMedia(kind:"reference"|"video"):void};
type Draft={revision:number;clipId:string;assetId:string;start:string;end:string;sourceStart:string;width:string;height:string;keys:OverlayKeyframe[]};
export function OverlayPanel({snapshot,plan,frame,frameTick,selectedId,select,edit,busy,importMedia}:Props){
 const episodeId=snapshot.production.activeEpisodeId;
 const record=snapshot.production.episodeOverlays?.find(item=>item.episodeId===episodeId);
 const document:OverlayDocument=record?.document??{version:1,clips:[]};
 const basis=overlayTimelineBasis(plan),stale=!!record&&record.timelineBasis!==basis;
 const selected=document.clips.find(clip=>clip.id===selectedId);
 const [newMode,setNewMode]=useState(false);
 const activeId=selected?.id??(newMode?"new":document.clips[0]?.id??"new");
 const original=document.clips.find(clip=>clip.id===activeId);
 const defaultEnd=Math.min(plan.totalFrames,frame+Math.ceil(plan.frameRate.num/plan.frameRate.den*2));
 const defaultDraft:Draft={revision:snapshot.revision,clipId:activeId,assetId:original?.assetId??"",start:String(original?original.timelineStartTick/frameTick:frame),end:String(original?original.timelineEndTick/frameTick:defaultEnd),sourceStart:String(original?original.sourceInTick/frameTick:0),width:String(original?.width??0.3),height:String(original?.height??0.3),keys:original?structuredClone(original.keyframes):[{frameOffset:0,x:0.65,y:0.05,opacity:1}]};
 const [stored,setStored]=useState<Draft>();const draft=stored?.revision===snapshot.revision&&stored.clipId===activeId?stored:defaultDraft;
 const set=(patch:Partial<Draft>)=>setStored({...draft,...patch});
 const asset=snapshot.assets.find(item=>item.id===draft.assetId);
 const [error,setError]=useState("");
 const update=(next:OverlayDocument,description:string)=>{
  if(!episodeId)return;setError("");
  try{if(next.clips.length)compileOverlay(next,plan);edit({type:"setEpisodeOverlay",episodeId,document:next,timelineBasis:basis},description);}
  catch(e){setError(e instanceof Error?e.message:String(e));}
 };
 const candidate=():OverlayClip=>{
  if(!asset||!(asset.kind==="image"||asset.kind==="video"))throw new Error("请选择实际导入的图片或视频。");
  if([draft.start,draft.end,draft.sourceStart,draft.width,draft.height].some(value=>!value.trim()))throw new Error("请填写完整范围和尺寸。");
  const start=Number(draft.start)*frameTick,end=Number(draft.end)*frameTick,sourceInTick=asset.kind==="image"?0:Number(draft.sourceStart)*frameTick,sourceOutTick=asset.kind==="image"?0:sourceInTick+end-start;
  if(asset.kind==="video"&&(asset.durationTick===undefined||sourceOutTick>asset.durationTick))throw new Error("叠加视频源区间超出真实时长。");
  return {id:original?.id??crypto.randomUUID(),assetId:asset.id,sha256:asset.sha256,kind:asset.kind==="image"?"still":"video",sourceInTick,sourceOutTick,timelineStartTick:start,timelineEndTick:end,width:Number(draft.width),height:Number(draft.height),keyframes:draft.keys};
 };
 const save=()=>{try{const clip=candidate();const clips=original?document.clips.map(item=>item.id===clip.id?clip:item):[...document.clips,clip];compileOverlay({version:1,clips},plan);select(clip.id);setNewMode(false);update({version:1,clips},original?"保存叠加片段":"添加 V2 叠加");}catch(e){setError(e instanceof Error?e.message:String(e));}};
 let sampled:ReturnType<typeof sampleOverlayFrame>=null;
 if(!stale&&record&&plan.totalFrames>0&&frame<plan.totalFrames){sampled=sampleOverlayFrame(compileOverlay(document,plan),frame);}
 const keyOffset=frame-Number(draft.start);
 const addKey=()=>{if(keyOffset<0||keyOffset>=Number(draft.end)-Number(draft.start)||draft.keys.some(key=>key.frameOffset===keyOffset))return;try{const clip=candidate();const current=sampleOverlayFrame(compileOverlay({version:1,clips:[clip]},plan),frame);if(!current)throw new Error("当前播放头不在叠加范围。");set({keys:[...draft.keys,{frameOffset:keyOffset,x:current.x/plan.width,y:current.y/plan.height,opacity:current.opacityByte/255}].sort((a,b)=>a.frameOffset-b.frameOffset)});setError("");}catch(e){setError(e instanceof Error?e.message:String(e));}};
 const pick=(id:string)=>{setStored(undefined);setNewMode(false);select(id);setError("");};
 return <details className="panel overlay-panel"><summary>V2 画中画 / 叠加层（实际合成）</summary>
  <p className="hint">一条独立画面轨，可导入静图或 1× 视频，保持宽高比放入归一化画框。不读取叠加视频音轨；音频仍由主轨和独立音轨决定。位置、不透明度、尺寸及关键帧由实际渲染器合成，不用网页假装成片。</p>
  {stale&&<div data-testid="overlay-stale" role="alert">主画面依据已变化，保留旧叠加记录；实际预览和导出已被阻止。请明确复核并重新绑定当前主时间线。<button disabled={busy} onClick={()=>update(document,"重新绑定 V2")}>重新绑定当前主时间线</button><button disabled={busy} onClick={()=>{if(window.confirm("清空本分集旧叠加记录？可撤销，不删除任何原始素材。")){update({version:1,clips:[]},"清空 V2 叠加");select("");setNewMode(true);}}}>清空旧 V2 记录</button></div>}
  {sampled&&<p data-testid="overlay-sample" data-x={sampled.x} data-y={sampled.y} data-opacity-byte={sampled.opacityByte}>当前合成参数：X {sampled.x}px · Y {sampled.y}px · {sampled.width}×{sampled.height}px · Alpha {sampled.opacityByte}/255</p>}
  <div className="row wrap"><button disabled={busy||!plan.totalFrames} onClick={()=>{setStored(undefined);setNewMode(true);select("");setError("");}}>新建 V2 片段</button><button disabled={busy} onClick={()=>importMedia("reference")}>导入叠加图片</button><button disabled={busy} onClick={()=>importMedia("video")}>导入叠加视频</button>
   <select aria-label="选择现有叠加片段" value={original?.id??""} onChange={e=>pick(e.target.value)}><option value="" disabled>新建或选择片段</option>{document.clips.map(clip=><option key={clip.id} value={clip.id}>{snapshot.assets.find(item=>item.id===clip.assetId)?.name??clip.id}</option>)}</select></div>
  <div className="row wrap"><label className="field">素材<select aria-label="叠加素材" value={draft.assetId} onChange={e=>set({assetId:e.target.value,sourceStart:"0"})}><option value="">选择已导入图片 / 视频</option>{snapshot.assets.filter(item=>item.kind==="image"||item.kind==="video").map(item=><option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
   <label className="field">起始主帧<input aria-label="叠加起始主帧" type="number" min="0" step="1" value={draft.start} onChange={e=>set({start:e.target.value})}/></label>
   <label className="field">结束主帧（不含）<input aria-label="叠加结束主帧" type="number" min="1" step="1" value={draft.end} onChange={e=>set({end:e.target.value})}/></label>
   {asset?.kind==="video"&&<label className="field">视频源起帧<input aria-label="叠加视频源起帧" type="number" min="0" step="1" value={draft.sourceStart} onChange={e=>set({sourceStart:e.target.value})}/></label>}
   <label className="field">画框宽度（0–1）<input aria-label="叠加归一化宽度" type="number" min="0" max="1" step=".05" value={draft.width} onChange={e=>set({width:e.target.value})}/></label>
   <label className="field">画框高度（0–1）<input aria-label="叠加归一化高度" type="number" min="0" max="1" step=".05" value={draft.height} onChange={e=>set({height:e.target.value})}/></label></div>
  <h2>位置 / 不透明度关键帧</h2>{draft.keys.map((key,index)=><div className="row wrap overlay-key" key={key.frameOffset}>
    <small>片段内第 {key.frameOffset} 帧</small>{(["x","y","opacity"] as const).map(channel=><label className="field" key={channel}>{channel==="opacity"?"不透明度":channel.toUpperCase()}（0–1）<input aria-label={`叠加关键帧 ${index+1} ${channel==="opacity"?"不透明度":channel.toUpperCase()}`} type="number" min="0" max="1" step=".05" value={Number.isFinite(key[channel])?key[channel]:""} onChange={e=>set({keys:draft.keys.map((item,i)=>i===index?{...item,[channel]:e.target.value===""?NaN:Number(e.target.value)}:item)})}/></label>)}
    {index>0&&<button disabled={busy} onClick={()=>set({keys:draft.keys.filter((_,i)=>i!==index)})}>移除卡点</button>}</div>)}
   <button disabled={busy||!Number.isSafeInteger(keyOffset)||keyOffset<=0||keyOffset>=Number(draft.end)-Number(draft.start)||draft.keys.some(key=>key.frameOffset===keyOffset)} onClick={addKey}>在主播放头增加叠加卡点</button>
   <div className="row wrap"><button className="primary" disabled={busy||!asset||!plan.totalFrames} onClick={save}>{original?"保存 V2 叠加修改":"添加 V2 叠加片段"}</button>{original&&<button disabled={busy} onClick={()=>{if(window.confirm("移除当前叠加片段？可撤销，不删除原始素材。")){update({version:1,clips:document.clips.filter(clip=>clip.id!==original.id)},"移除 V2 片段");select("");setNewMode(true);setStored(undefined);}}}>移除 V2 片段</button>}</div>
  {error&&<p role="alert">{error}</p>}
 </details>;
}
