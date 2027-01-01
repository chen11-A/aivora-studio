import {ManualReturn} from "./ManualReturn";
import {PropContinuity} from "./PropContinuity";
import {ContinuityReference} from "./ContinuityReference";
import {ComfyShotPanel} from "./ComfyShotPanel";
import type {DesktopRequest,DesktopResponse} from "../app/contracts";
import {ObservationPanel} from "./ObservationPanel";
import type {ObservationSelection} from "../app/extra-contracts";
import {useState} from "react";
import type {BatchReview,RevisionEdit,Snapshot} from "../app/contracts";
import {ticksToSeconds,isRetimed} from "../timeline";
import {currentDirectorProposal} from "../film";
export function TakePanel({snapshot,shotId,busy,edit,onProject}:{snapshot:Snapshot;shotId:string;busy:boolean;edit(command:RevisionEdit,description:string):void;onProject(response:Extract<DesktopResponse,{kind:"project"}>):void}){
 const [assetId,setAsset]=useState("");
 const proposal=currentDirectorProposal(snapshot.film);
 const selection=snapshot.production.takeSelections.find(item=>item.shotId===shotId);
 const takes=snapshot.production.takes.filter(item=>item.shotId===shotId);
 const clip=snapshot.timeline.tracks.find(t=>t.kind==="video")?.clips.find(c=>(c.shotId??c.id)===shotId);
 const usesNative=!!clip&&(snapshot.timeline.audioMode===undefined||snapshot.timeline.audioMode==="native"||
   snapshot.timeline.audioMode==="mixed"&&!!clip.audio&&["native-mix","clean-ambient"].includes(clip.audio.participation)&&(clip.audio.gain??1)>0);
 if(!proposal?.shots.some(item=>item.id===shotId))return null;
 const currentSubtitleLines=clip?snapshot.production.subtitleDocuments.find(d=>d.episodeId===snapshot.production.activeEpisodeId)?.document.lines.filter(line=>
   line.shotId===shotId&&line.originClipId===(clip.originClipId??clip.id)&&line.videoAssetId===clip.assetId&&
   (line.takeId===undefined||line.takeId===clip.takeId))??[]:[];
 function adopt(take:typeof takes[number],fixedWindow?:true){
  if(!fixedWindow&&usesNative&&selection?.takeId!==take.id&&
    !window.confirm("普通换版会替换当前镜头画面和素材原声。保留原声请取消，改用剪辑页的保声换画。确认一起更换？"))return;
  if((take.stageGuide||fixedWindow)&&currentSubtitleLines.length){
    if(!window.confirm(`采用此回片并重新定位 ${currentSubtitleLines.length} 条现有字幕及已绑定录音？只允许保留同句、原时间区间和同一录音；原逐词高亮及模型审片需重新核实。如无法精确定位则不修改剪辑。`))return;
    edit({type:"adoptShotTake",takeId:take.id,subtitleReanchorReviewed:true,...(fixedWindow?{fixedWindow}:{})},fixedWindow?"固定窗口换用候选":"采用候选并重新定位字幕");
  }else if(fixedWindow)edit({type:"adoptShotTake",takeId:take.id,fixedWindow},"固定窗口换用候选");
  else edit({type:"adoptShotTake",takeId:take.id},"采用候选视频");
 }
 function fixedReason(take:typeof takes[number]){
  if(usesNative)return "当前镜头启用了素材原声；等长换片仍可能改变原声音。请先明确安排独立音轨或关闭原声。";
  if(!takes.some(t=>t.id===selection?.takeId&&t.proposalId===take.proposalId&&t.outlineId===take.outlineId&&t.scriptRevision===take.scriptRevision&&!t.staleReason))return "固定窗口需要本稿当前已采用的候选。";
  if(!clip||snapshot.timeline.tracks.find(t=>t.kind==="video")?.clips.filter(c=>(c.shotId??c.id)===shotId).length!==1||
    clip.takeId!==selection?.takeId||isRetimed(clip.retime)||clip.transitionIn||
    snapshot.timeline.tracks.find(t=>t.kind==="video")?.clips.some(c=>c.transitionIn?.leftClipId===clip.id))return "固定窗口要求当前单个 1× 片段且无相邻叠化。";
  if(take.sourceOutTick-take.sourceInTick!==clip.sourceOutTick-clip.sourceInTick)return "候选与当前剪辑窗口不等长，不自动裁剪、加速或补帧。";
  if(snapshot.production.episodeOverlays?.some(item=>item.episodeId===snapshot.production.activeEpisodeId&&item.document.clips.length))return "当前分集存在叠加轨，请先明确处理叠加依据。";
  return "";
 }
 return <details className="take-panel">
  <summary>视频候选 {takes.length} · {selection?.locked?"已锁定":"未锁定"}</summary>
  <ManualReturn key={JSON.stringify([snapshot.project.id,shotId,snapshot.revision])} snapshot={snapshot} shotId={shotId} disabled={busy||!!selection?.locked}
    add={id=>edit({type:"addShotTake",shotId,assetId:id},"手工认领为视频候选")}/>
  <div className="row wrap"><select aria-label="新增视频候选素材" value={assetId} onChange={e=>setAsset(e.target.value)}><option value="">选择已导入视频</option>{snapshot.assets.filter(item=>item.kind==="video").map(item=><option key={item.id} value={item.id}>{item.name}</option>)}</select><button disabled={!assetId||busy} onClick={()=>edit({type:"addShotTake",shotId,assetId},"加入视频候选")}>加入视频候选</button></div>
  {takes.map(take=>{const current=take.proposalId===proposal.id&&take.scriptRevision===snapshot.film.scriptRevision&&!take.staleReason;const fixed=!!selection?.takeId&&selection.takeId!==take.id&&current&&!take.stageGuide,reason=fixed?fixedReason(take):"";return <div className="candidate-row" key={take.id}><small>{snapshot.assets.find(item=>item.id===take.assetId)?.name} · {current?"本稿候选":"历史候选"}{selection?.takeId===take.id?" · 已采用":""}{take.group?` · 人工组 ${take.group.id.slice(0,8)} · ${ticksToSeconds(take.sourceInTick).toFixed(3)}–${ticksToSeconds(take.sourceOutTick).toFixed(3)}s`:""}</small>{take.stageGuide&&usesNative&&current&&selection?.takeId!==take.id&&<small>此镜头启用了素材原声。采用会改用回片原声，不会复制旧声音；若会丢失已启用的原声，软件将阻止采用。独立音轨不变。</small>}<button disabled={busy||!current||selection?.locked||selection?.takeId===take.id} onClick={()=>adopt(take)}>{take.stageGuide&&currentSubtitleLines.length?"采用并重新定位字幕":"采用候选视频"}</button>{fixed&&<><button disabled={busy||selection?.locked||!!reason} onClick={()=>adopt(take,true)}>固定窗口换用（保留声音与剪点）</button><small>候选源区间 {ticksToSeconds(take.sourceInTick).toFixed(3)}–{ticksToSeconds(take.sourceOutTick).toFixed(3)}s，不变更剪辑窗口。</small>{reason&&<small>{reason}</small>}</>}</div>;})}
  <PropContinuity snapshot={snapshot} shotId={shotId}/>
  <ContinuityReference snapshot={snapshot} shotId={shotId} busy={busy}/>
  <ComfyShotPanel snapshot={snapshot} shotId={shotId} busy={busy} locked={!!selection?.locked} onProject={onProject}/>
  <ObservationPanel snapshot={snapshot} busy={busy} choices={takes.flatMap(take=>{const name=snapshot.assets.find(asset=>asset.id===take.assetId)?.name??take.id;const review={label:`观察 ${name}`,selection:{purpose:"take-review",takeId:take.id} as ObservationSelection};return selection?.takeId&&selection.takeId!==take.id?[review,{label:`与已采用对比 ${name}`,selection:{purpose:"comparison",alternateTakeId:take.id} as ObservationSelection}]:[review];})}/>
  <button onClick={()=>edit({type:"setShotLock",shotId,locked:!selection?.locked},selection?.locked?"解锁镜头":"锁定镜头")} disabled={busy}>{selection?.locked?"解锁镜头":"锁定镜头"}</button>
  <p className="hint">导入或回片不自动替换已经采用的视频；锁定镜头不进入自动批次。</p>
 </details>;
}

export function BatchPanel({snapshot,shotIds,busy,act}:{snapshot:Snapshot;shotIds:string[];busy:boolean;act:(request:DesktopRequest,description:string)=>Promise<void>}){
 const proposal=currentDirectorProposal(snapshot.film);
 const available=proposal?.shots.filter(shot=>shotIds.includes(shot.id)&&!snapshot.production.takeSelections.some(item=>item.shotId===shot.id&&item.locked))??[];
 const [selected,setSelected]=useState<string[]>([]);const [review,setReview]=useState<BatchReview>();const [error,setError]=useState("");const [requesting,setRequesting]=useState(false);
 const [approved,setApproved]=useState("");
 const [limit,setLimit]=useState("");
 const valid=review?.revision===snapshot.revision&&review.projectId===snapshot.project.id?review:undefined;
 if(!proposal||!available.length)return null;
 async function prepare(){setApproved("");setLimit("");setRequesting(true);setError("");setReview(undefined);try{const response=await window.aivoraV4.request({kind:"prepareBatch",projectId:snapshot.project.id,revision:snapshot.revision,shotIds:selected.filter(id=>available.some(shot=>shot.id===id))});if(response.kind==="batchReview")setReview(response.review);}catch(e){setError(e instanceof Error?e.message:String(e));}finally{setRequesting(false);}}
 return <details className="panel batch-panel"><summary>批量生成审查（不自动派发）</summary><div className="row wrap"><button onClick={()=>{setSelected(available.filter(shot=>!snapshot.production.takeSelections.some(item=>item.shotId===shot.id&&item.takeId)).map(shot=>shot.id));setReview(undefined);}}>选择尚未采用的镜头</button><button onClick={()=>{setSelected([]);setReview(undefined);}}>清空选择</button></div>
 {available.map((shot,index)=><label className="row" key={shot.id}><input type="checkbox" checked={selected.includes(shot.id)} onChange={e=>{setSelected(old=>e.target.checked?[...old,shot.id]:old.filter(item=>item!==shot.id));setReview(undefined);}}/>镜头 {index+1} · {shot.title}</label>)}
 <button disabled={busy||requesting||!selected.some(id=>available.some(shot=>shot.id===id))} onClick={()=>void prepare()}>审查所选批次</button>
 {valid&&<section className="candidate-row" data-testid="batch-review">
 <strong>{valid.jobs.length} 镜 · {valid.canDispatch?"待明确批准":"不可派发"}</strong>
 <p>{valid.reason ?? "只完成核对，尚未发送。"} {valid.routeLabel}</p>
 <small>修订 {valid.revision} · 请求摘要 {valid.digest.slice(0,12)} · {valid.jobs.reduce((n,j)=>n+j.referenceCandidateIds.length,0)} 个拟选关联</small>
 {valid.entries?.map(row=><details key={row.shotId}><summary>{row.shotId} · {row.mode} · {row.seconds}s · 输入图 {row.inputs.length} 张</summary>
 <p>{row.prompt}</p><p>实际拟传图摘要 {row.inputs.join(" / ")||"无"}</p>
 <p>输入图估算上限 ${(row.inputCost/1e6).toFixed(6)} · 本镜合计 ${(row.ceiling/1e6).toFixed(6)}</p></details>)}
 {valid.estimatedCeilingMicrosUsd!==undefined&&<p>本机估算最高 ${(valid.estimatedCeilingMicrosUsd/1e6).toFixed(6)}，不代表远端账单或余额。{valid.expiresAt&&new Date(valid.expiresAt).toLocaleTimeString()} 前有效</p>}
 {valid.sampleDigest&&<label><input type="checkbox" checked={approved===valid.sampleDigest} onChange={e=>setApproved(e.target.checked?valid.sampleDigest!:"")}/>我已原速连看并认可同段动作与可读性，仅批准本批次
 {valid.samples?.map(line=><p key={line}>{line}</p>)}</label>}
 {valid.paid&&<label>本次允许实付的美元上限<input type="number" min="0" step="0.01" value={limit} onChange={e=>setLimit(e.target.value)}/></label>}
 <div className="row"><button disabled={busy||requesting} onClick={()=>void prepare()}>核对授权与赠金</button>
 {valid.canDispatch&&<button disabled={busy||requesting||!!valid.sampleDigest&&approved!==valid.sampleDigest||
   !!valid.paid&&(!limit||Math.floor(Number(limit)*1e6)<(valid.estimatedCeilingMicrosUsd??Infinity))}
 onClick={()=>{setReview(undefined);setError("");setRequesting(true);
 void act({kind:"authorizeBatch",projectId:valid.projectId,revision:valid.revision,digest:valid.digest,
 ...(valid.paid?{paidLimitMicrosUsd:Math.floor(Number(limit)*1e6)}:{}),...(approved?{sampleDigest:approved}:{})},"批次回片核对")
 .catch(e=>setError(e instanceof Error?e.message:String(e))).finally(()=>setRequesting(false));}}>
 {valid.paid?"确认实付并提交这一镜":"批准本批次并立即发送"}</button>}
 <button onClick={()=>setReview(undefined)}>取消批次</button></div></section>}
 {error&&<p role="alert">{error}</p>}
 {snapshot.production.jobs.length>0&&<div>{snapshot.production.jobs.map(job=><p key={job.id}>{job.shotId} · {job.status}{job.error?" · "+job.error:""}</p>)}</div>}
 </details>;
}
