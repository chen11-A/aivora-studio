import {useState} from "react";
import {labelFor} from "../film/dialogue";
import type {DesktopResponse,Snapshot} from "../app/contracts";
import type {ExtraDesktopResponse,ExtraDesktopRequest} from "../app/extra-contracts";
import type {OutlinePreparedReview,OutlineProgress} from "../production/outline-session";

type ProgressResponse=Extract<ExtraDesktopResponse,{kind:"storyApproved"|"outlineRequestPreview"|"outlineProgress"}>;
export function StoryReview({snapshot,busy,onProject}:{snapshot:Snapshot;busy:boolean;onProject(response:Extract<DesktopResponse,{kind:"project"}>):void}){
 const [manifest,setManifest]=useState<Extract<ExtraDesktopResponse,{kind:"storySegments"}>>();
 const [approved,setApproved]=useState<Extract<ExtraDesktopResponse,{kind:"storyApproved"}>>();
 const [preview,setPreview]=useState<Extract<ExtraDesktopResponse,{kind:"outlineRequestPreview"}>>();
 const [progress,setProgress]=useState<ProgressResponse>();
 const [running,setRunning]=useState(false);const [error,setError]=useState("");const [chunkId,setChunkId]=useState("");const [boundaries,setBoundaries]=useState<number[]>();
 const current=manifest?.projectId===snapshot.project.id&&manifest.revision===snapshot.revision?manifest.manifest:undefined;
 const accepted=approved?.projectId===snapshot.project.id&&approved.revision===snapshot.revision?approved.approved:undefined;
 const display=preview?.projectId===snapshot.project.id&&preview.revision===snapshot.revision?preview:undefined;
 const review=accepted&&progress?.projectId===snapshot.project.id&&progress.revision===snapshot.revision&&
   progress.progress.approvalId===accepted.scope.approvalId?progress.progress:undefined;
 async function invoke(request:ExtraDesktopRequest){
  setRunning(true);setError("");
  try{
   const response=await window.aivoraV4.request(request);
   if(response.kind==="storySegments"){setManifest(response);setApproved(undefined);setPreview(undefined);setProgress(undefined);setChunkId(response.manifest.chunks[0]?.id??"");}
   else if(response.kind==="storyApproved"){setApproved(response);setPreview(undefined);setProgress(response);setChunkId(response.progress.nextChunkId??chunkId);}
   else if(response.kind==="outlineRequestPreview"){setPreview(response);setProgress(response);}
   else if(response.kind==="outlineProgress"){setProgress(response);setPreview(undefined);setChunkId(response.progress.nextChunkId??"");}
   else if(response.kind==="project"){setPreview(undefined);setProgress(undefined);setApproved(undefined);onProject(response);}
  }catch(e){if(request.kind==="dispatchOutlineChunk")setPreview(undefined);setError(e instanceof Error?e.message:String(e));}
  finally{setRunning(false);}
 }
 const identity={projectId:snapshot.project.id,revision:snapshot.revision};
 return <details className="panel story-review"><summary>长篇原文分块与模型请求审查</summary>
  <p className="hint">依据章节和完整字符范围整理原文，不截断尾句；仅确认分块，不等于上传或生成授权。后续每份实际请求仍需独立核对模型权限、费用和赠金证明。现有本地节拍编辑仍可工作。</p>
  <button disabled={busy||running||!snapshot.project.scriptText.trim()} onClick={()=>{setBoundaries(undefined);void invoke({kind:"storySegments",...identity});}}>审查完整原文分块</button>
  {current&&<section data-testid="story-segments"><p>{current.chunks.length} 个连续区间 · {current.text.length} UTF-16 字符单元 · 原文 SHA256 {current.sourceHash.slice(0,16)}</p>
   {current.chunks.map((chunk,index)=><details key={chunk.id}><summary>分块 {index+1} · [{chunk.start}, {chunk.end}) {chunk.headingHint??""}</summary><pre>{current.text.slice(chunk.start,chunk.end)}</pre>{index<current.chunks.length-1&&<button disabled={busy||running} onClick={()=>{const revised=current.chunks.filter((_,i)=>i!==index).map(item=>item.end);setBoundaries(revised);void invoke({kind:"storySegments",...identity,boundaries:revised});}}>与下一块合并</button>}</details>)}
   <button disabled={busy||running||!!accepted} onClick={()=>void invoke({kind:"approveStorySegments",...identity,sourceHash:current.sourceHash,chunkIds:current.chunks.map(chunk=>chunk.id),boundaries})}>{accepted?"分块已确认":"确认这些原文分块"}</button>
  </section>}
  {accepted&&<div className="row wrap"><select aria-label="选择已确认分块" value={chunkId} onChange={e=>{setChunkId(e.target.value);setPreview(undefined);}}>{accepted.chunks.map((chunk,index)=><option value={chunk.id} key={chunk.id}>分块 {index+1} [{chunk.start},{chunk.end})</option>)}</select><button disabled={busy||running||!chunkId} onClick={()=>void invoke({kind:"previewOutlineRequest",...identity,approvalId:accepted.scope.approvalId,chunkId})}>编译本地纲要请求</button></div>}
  {accepted&&review&&<p data-testid="outline-progress">已覆盖 {review.completedChunkIds.length}/{accepted.chunks.length} 个分块（含本地空白），尚未采用模型纲要。</p>}
  {display&&<><RequestPreview id={display.request.requestId} job={display.request.job} prepared={display.prepared}/>
   {accepted&&display.prepared&&<div className="row wrap"><button disabled={busy||running} onClick={()=>void invoke({kind:"dispatchOutlineChunk",...identity,approvalId:accepted.scope.approvalId,requestId:display.prepared!.requestId,preparationId:display.prepared!.preparationId})}>核对本次授权并生成分块候选</button>{running&&<button onClick={()=>void window.aivoraV4.request({kind:"cancelOutlineChunk",...identity,approvalId:accepted.scope.approvalId,requestId:display.prepared!.requestId,preparationId:display.prepared!.preparationId}).catch(e=>setError(e instanceof Error?e.message:String(e)))}>取消本次请求</button>}</div>}</>}
  {accepted&&review?.candidate&&<CandidateReview key={review.candidate.id} candidate={review.candidate} source={snapshot.project.scriptText} busy={busy||running}
    confirm={confirmations=>void invoke({kind:"confirmOutlineCandidate",...identity,approvalId:accepted.scope.approvalId,candidateId:review.candidate!.id,confirmations})}/>}
  {error&&<p role="alert">{error}</p>}
 </details>;
}
function CandidateReview({candidate,source,busy,confirm}:{candidate:NonNullable<OutlineProgress["candidate"]>;source:string;busy:boolean;confirm(values:{beatId:string;speakerId:string}[]):void}){
 const [speakers,setSpeakers]=useState<Record<string,string>>({});
 const {outline,speakerReviews,proposedExpansions,actionTextReview}=candidate.value;
 const entity=(id:string)=>{const e=outline.entities.find(item=>item.id===id);return e?labelFor(e):id;};
 return <section data-testid="outline-candidate"><strong>完整模型纲要候选 · 待人工确认</strong>
  <p>{outline.scenes.length} 场 · {outline.beats.length} 个节拍 · {outline.entities.length} 个身份。结构与原文引文已核查，不代表剧情理解正确或实际完成拍摄。</p>
  <details><summary>核对场次、身份和完整节拍</summary>
   <p>{outline.entities.map(item=>`${item.kind==="character"?"角色":item.kind==="location"?"场景":"道具"}：${item.name}`).join("；")}</p>
   {outline.beats.map(beat=><article key={beat.id} className="candidate-row"><small>{outline.scenes.find(s=>s.id===beat.sceneId)?.title} · [{beat.sourceStart}, {beat.sourceEnd})</small><p>原文：{source.slice(beat.sourceStart,beat.sourceEnd)}</p><p>{beat.kind==="dialogue"?`${entity(beat.speakerId!)}：`:"动作："}{beat.text}</p>
    <small>参考身份：{[...(beat.characterIds??[]),...(beat.props??[])].map(entity).join("、")||"未标注"}</small></article>)}
  </details>
  {(!!actionTextReview.unextractedRanges.length||!!actionTextReview.unlocatedBeatIds.length)&&<p className="hint">有 {actionTextReview.unextractedRanges.length} 处原文引文未逐字定位于动作文字、{actionTextReview.unlocatedBeatIds.length} 条动作无法唯一定位，需复核关键因果，不能据此直接认定漏拍。</p>}
  {!!proposedExpansions.length&&<details><summary>仅供审查的创作扩写建议（{proposedExpansions.length}）</summary><p>以下建议不是原文事实，不会作为已确认事实写入。</p>{proposedExpansions.map((item,i)=><p key={i}>{outline.beats.find(b=>b.id===item.beatId)?.text} · {item.description}</p>)}</details>}
  {speakerReviews.map(item=><label className="field" key={item.beatId}>不明确的说话人 · {outline.beats.find(beat=>beat.id===item.beatId)?.text}（模型建议 {entity(item.speakerId)}）
    <select aria-label={`确认说话人 ${item.beatId}`} disabled={busy} value={speakers[item.beatId]??""} onChange={e=>setSpeakers(old=>({...old,[item.beatId]:e.target.value}))}><option value="">请选择</option>{outline.entities.filter(entity=>entity.kind==="character").map(entity=><option key={entity.id} value={entity.id}>{entity.name}</option>)}</select></label>)}
  <button disabled={busy||speakerReviews.some(item=>!speakers[item.beatId])} onClick={()=>confirm(speakerReviews.map(item=>({beatId:item.beatId,speakerId:speakers[item.beatId]!})))}>确认完整纲要并保存故事节拍</button>
 </section>;
}
function RequestPreview({id,job,prepared}:{id:string;job:{prompt:string;schema:unknown;maxOutputTokens:number};prepared?:OutlinePreparedReview}){
 return <section data-testid="compiled-story-request"><strong>{prepared?"已准备指定请求 · 尚未派发":"已编译本地结构化请求 · 不可派发"}</strong><p>请求摘要 {id.slice(0,20)} · {job.prompt.length} 字符 · 输出预算 {job.maxOutputTokens} token。{prepared?"执行前仍须独立核对精确费用授权及可信赠金证明。":"模型权限与赠金证据未核实，无网络请求。"}</p>
  {prepared&&<p>{prepared.provider} · {prepared.model} / {prepared.modelVersion} · 派发请求 {prepared.requestId} · 请求体 SHA256 {prepared.bodySha256}</p>}
  <details><summary>查看完整本地请求与 JSON schema</summary><pre>{job.prompt}</pre><pre>{JSON.stringify(job.schema,null,2)}</pre></details></section>;
}
export function DirectorRequestPreview({snapshot,busy,onProject}:{snapshot:Snapshot;busy:boolean;onProject(response:Extract<DesktopResponse,{kind:"project"}>):void}){
 const [result,setResult]=useState<Extract<ExtraDesktopResponse,{kind:"directorRequestPreview"}>>();const [running,setRunning]=useState(false);const [error,setError]=useState("");
 const current=result?.revision===snapshot.revision&&result.projectId===snapshot.project.id?result:undefined;
 const identity={projectId:snapshot.project.id,revision:snapshot.revision};
 async function invoke(request:ExtraDesktopRequest){
  setRunning(true);setError("");
  try{const response=await window.aivoraV4.request(request);
   if(response.kind==="directorRequestPreview")setResult(response);
   else if(response.kind==="project"){setResult(undefined);onProject(response);}
   else if(response.kind==="cancelled"){setResult(undefined);}
  }catch(e){if(request.kind==="dispatchDirectorCandidate")setResult(undefined);setError(e instanceof Error?e.message:String(e));}
  finally{setRunning(false);}
 }
 return <details id="director-unit-review" className="panel story-review"><summary>导演模型结构化请求</summary>
  <button disabled={running||busy||snapshot.film.outline?.scriptRevision!==snapshot.film.scriptRevision} onClick={()=>void invoke({kind:"previewDirectorRequest",...identity})}>编译当前导演请求</button>
  {current?.progress&&<section><p data-testid="director-unit-progress">已核实 {current.progress.completed}/{current.progress.total} 个导演单元；草稿不代表已采用计划。</p>
   <p className="hint">按真实场次和原子节拍划分；当前是本地输入/回复大小规划，不是供应商实际 token 上限。每份请求单独核对权限及赠金。</p>
   {current.progress.blocked&&<p role="alert">{current.progress.blocked}</p>}
   {current.progress.ready&&<button disabled={busy||running} onClick={()=>void invoke({kind:"finalizeDirectorDraft",...identity,draftId:current.progress!.draftId})}>保存已核实完整导演候选</button>}
  </section>}
  {current&&<><RequestPreview id={current.request.requestId} job={current.request.job} prepared={current.prepared}/>
   {current.prepared&&<div className="row wrap"><button disabled={busy||running} onClick={()=>void invoke({kind:"dispatchDirectorCandidate",...identity,requestId:current.prepared!.requestId,preparationId:current.prepared!.preparationId})}>核对本次授权并生成导演候选</button>
    {running&&<button onClick={()=>void window.aivoraV4.request({kind:"cancelDirectorCandidate",...identity,requestId:current.prepared!.requestId,preparationId:current.prepared!.preparationId}).catch(e=>setError(e instanceof Error?e.message:String(e)))}>取消导演请求</button>}</div>}</>}
  {error&&<p role="alert">{error}</p>}
 </details>;
}
