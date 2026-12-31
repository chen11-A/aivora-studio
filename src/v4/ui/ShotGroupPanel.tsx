import {GroupSemanticReview} from "./GroupSemanticReview";
import {GroupCutReview} from "./GroupCutReview";
import {useState} from "react";
import type {RevisionEdit,Snapshot} from "../app/contracts";
import {groupShotOptions,validateShotGroup} from "../app/shot-group";
import {frameToTick,ticksToSeconds} from "../timeline";
export function ShotGroupPanel({snapshot,busy,edit}:{snapshot:Snapshot;busy:boolean;edit(command:RevisionEdit,description:string):void}){
 const shots=groupShotOptions(snapshot);
 const [assetId,setAssetId]=useState("");
 const [ranges,setRanges]=useState<Record<string,{start:string;end:string}>>({});
 const [reviewed,setReviewed]=useState(false);
 const asset=snapshot.assets.find(item=>item.id===assetId&&item.kind==="video");
 const frameTick=frameToTick(1,snapshot.timeline.frameRate);
 const maxFrame=Math.floor((asset?.durationTick??0)/frameTick);
 const selected=shots.filter(shot=>ranges[shot.id]!==undefined).map(shot=>shot.id);
 const rows=shots.filter(shot=>ranges[shot.id]!==undefined).map(shot=>({shotId:shot.id,startFrame:ranges[shot.id]!.start.trim()===""?NaN:Number(ranges[shot.id]!.start),endFrame:ranges[shot.id]!.end.trim()===""?NaN:Number(ranges[shot.id]!.end)}));
 let error="";try{validateShotGroup(snapshot,assetId,rows);}catch(e){error=e instanceof Error?e.message:String(e);}
 if(shots.length<2||!snapshot.assets.some(item=>item.kind==="video"))return null;
 function toggle(id:string,checked:boolean){setReviewed(false);setRanges(old=>{const next={...old};if(checked)next[id]={start:"",end:""};else delete next[id];return next;});}
 function change(id:string,key:"start"|"end",value:string){setReviewed(false);setRanges(old=>({...old,[id]:{...old[id]!,[key]:value}}));}
 return <details className="panel batch-panel"><summary>长视频按镜头分段登记（候选）</summary>
  <p className="hint">同一已导入原片可分配给多个当前分集镜头。手动核对切点，登记一次即可形成独立候选；不裁毁原片、不采用候选、不改变锁定状态。切点依据为人工，不代表模型已识别剧情或镜头匹配。</p>
  <label className="field">已导入原片<select aria-label="镜头组原片" value={assetId} disabled={busy} onChange={e=>{setAssetId(e.target.value);setRanges({});setReviewed(false);}}><option value="">选择视频</option>{snapshot.assets.filter(item=>item.kind==="video"&&item.durationTick).map(item=><option key={item.id} value={item.id}>{item.name} · {ticksToSeconds(item.durationTick!).toFixed(3)}s</option>)}</select></label>
  {asset&&<><p className="hint">实际时长 {ticksToSeconds(asset.durationTick!).toFixed(3)}s · 项目时间格 {snapshot.timeline.frameRate.num}/{snapshot.timeline.frameRate.den} FPS · 结束帧最多 {maxFrame}（不含）。使用项目时间格换算原片时间，不假定原片帧率相同。</p>
   <GroupCutReview key={asset.id} snapshot={snapshot} assetId={asset.id} busy={busy}/>
   <GroupSemanticReview key={snapshot.project.id+":"+snapshot.revision+":"+snapshot.production.activeEpisodeId+":"+asset.id+":"+selected.join("|")} snapshot={snapshot} assetId={asset.id} shotIds={selected} maxFrame={maxFrame} busy={busy}/>
   {shots.map((shot,index)=>{const range=ranges[shot.id],locked=snapshot.production.takeSelections.some(item=>item.shotId===shot.id&&item.locked);return <div className="candidate-row" key={shot.id}>
    <label className="row"><input aria-label={`登记组镜头 ${index+1}`} type="checkbox" checked={!!range} disabled={busy} onChange={e=>toggle(shot.id,e.target.checked)}/>镜头 {index+1} · {shot.title}{locked?" · 已锁定（只加入候选）":""}</label>
    {range&&<div className="row wrap"><label className="field">源起点（项目帧）<input aria-label={`镜头组 ${index+1} 源起帧`} type="number" min="0" max={maxFrame-1} step="1" value={range.start} disabled={busy} onChange={e=>change(shot.id,"start",e.target.value)}/></label><label className="field">源终点（不含）<input aria-label={`镜头组 ${index+1} 源终帧`} type="number" min="1" max={maxFrame} step="1" value={range.end} disabled={busy} onChange={e=>change(shot.id,"end",e.target.value)}/></label>{range.start!==""&&range.end!==""&&<small>{ticksToSeconds(Number(range.start)*frameTick).toFixed(3)}–{ticksToSeconds(Number(range.end)*frameTick).toFixed(3)}s</small>}</div>}
   </div>;})}
   {error&&<p className="hint" role="status">{error}</p>}
   <label className="row"><input aria-label="人工确认镜头组切点" type="checkbox" checked={reviewed} disabled={busy||!!error} onChange={e=>setReviewed(e.target.checked)}/>我已人工核对原片与上述镜头切点，不自动采用。</label>
   <button className="primary" disabled={busy||!!error||!reviewed} onClick={()=>edit({type:"registerShotGroup",assetId,rows,manualReviewed:true},"登记镜头组候选")}>登记 {rows.length} 个候选片段</button>
  </>}
 </details>;
}
