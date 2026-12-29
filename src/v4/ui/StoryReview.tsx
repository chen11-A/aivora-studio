import {useState} from "react";
import type {Snapshot} from "../app/contracts";
import type {ExtraDesktopResponse,ExtraDesktopRequest} from "../app/extra-contracts";
export function StoryReview({snapshot,busy}:{snapshot:Snapshot;busy:boolean}){
 const [manifest,setManifest]=useState<Extract<ExtraDesktopResponse,{kind:"storySegments"}>>();
 const [approved,setApproved]=useState<Extract<ExtraDesktopResponse,{kind:"storyApproved"}>>();
 const [preview,setPreview]=useState<Extract<ExtraDesktopResponse,{kind:"outlineRequestPreview"}>>();
 const [running,setRunning]=useState(false);const [error,setError]=useState("");const [chunkId,setChunkId]=useState("");const [boundaries,setBoundaries]=useState<number[]>();
 const current=manifest?.projectId===snapshot.project.id&&manifest.revision===snapshot.revision?manifest.manifest:undefined;
 const accepted=approved?.projectId===snapshot.project.id&&approved.revision===snapshot.revision?approved.approved:undefined;
 const display=preview?.projectId===snapshot.project.id&&preview.revision===snapshot.revision?preview.request:undefined;
 async function invoke(request:ExtraDesktopRequest){setRunning(true);setError("");try{const response=await window.aivoraV4.request(request);if(response.kind==="storySegments"){setManifest(response);setApproved(undefined);setPreview(undefined);setChunkId(response.manifest.chunks[0]?.id??"");}else if(response.kind==="storyApproved"){setApproved(response);setPreview(undefined);}else if(response.kind==="outlineRequestPreview")setPreview(response);}catch(e){setError(e instanceof Error?e.message:String(e));}finally{setRunning(false);}}
 const identity={projectId:snapshot.project.id,revision:snapshot.revision};
 return <details className="panel story-review"><summary>长篇原文分块与模型请求审查（仅本地）</summary>
  <p className="hint">依据章节和完整字符范围整理原文，不截断尾句；仅确认分块，不等于上传或生成授权。现有本地节拍编辑仍可工作。</p>
  <button disabled={busy||running||!snapshot.project.scriptText.trim()} onClick={()=>{setBoundaries(undefined);void invoke({kind:"storySegments",...identity});}}>审查完整原文分块</button>
  {current&&<section data-testid="story-segments"><p>{current.chunks.length} 个连续区间 · {current.text.length} UTF-16 字符单元 · 原文 SHA256 {current.sourceHash.slice(0,16)}</p>
   {current.chunks.map((chunk,index)=><details key={chunk.id}><summary>分块 {index+1} · [{chunk.start}, {chunk.end}) {chunk.headingHint??""}</summary><pre>{current.text.slice(chunk.start,chunk.end)}</pre>{index<current.chunks.length-1&&<button disabled={busy||running} onClick={()=>{const revised=current.chunks.filter((_,i)=>i!==index).map(item=>item.end);setBoundaries(revised);void invoke({kind:"storySegments",...identity,boundaries:revised});}}>与下一块合并</button>}</details>)}
   <button disabled={busy||running||!!accepted} onClick={()=>void invoke({kind:"approveStorySegments",...identity,sourceHash:current.sourceHash,chunkIds:current.chunks.map(chunk=>chunk.id),boundaries})}>{accepted?"分块已确认":"确认这些原文分块"}</button>
  </section>}
  {accepted&&<div className="row wrap"><select aria-label="选择已确认分块" value={chunkId} onChange={e=>{setChunkId(e.target.value);setPreview(undefined);}}>{accepted.chunks.map((chunk,index)=><option value={chunk.id} key={chunk.id}>分块 {index+1} [{chunk.start},{chunk.end})</option>)}</select><button disabled={busy||running||!chunkId} onClick={()=>void invoke({kind:"previewOutlineRequest",...identity,approvalId:accepted.scope.approvalId,chunkId})}>编译本地纲要请求</button></div>}
  {display&&<RequestPreview id={display.requestId} job={display.job}/>}
  {error&&<p role="alert">{error}</p>}
 </details>;
}
function RequestPreview({id,job}:{id:string;job:{prompt:string;schema:unknown;maxOutputTokens:number}}){
 return <section data-testid="compiled-story-request"><strong>已编译本地结构化请求 · 不可派发</strong><p>请求摘要 {id.slice(0,20)} · {job.prompt.length} 字符 · 输出预算 {job.maxOutputTokens} token。模型权限与赠金证据未核实，无网络请求。</p><details><summary>查看完整本地请求与 JSON schema</summary><pre>{job.prompt}</pre><pre>{JSON.stringify(job.schema,null,2)}</pre></details></section>;
}
export function DirectorRequestPreview({snapshot,busy}:{snapshot:Snapshot;busy:boolean}){
 const [result,setResult]=useState<Extract<ExtraDesktopResponse,{kind:"directorRequestPreview"}>>();const [running,setRunning]=useState(false);const [error,setError]=useState("");
 const current=result?.revision===snapshot.revision&&result.projectId===snapshot.project.id?result.request:undefined;
 return <details className="panel story-review"><summary>导演模型结构化请求（仅本地审查）</summary><button disabled={running||busy||snapshot.film.outline?.scriptRevision!==snapshot.film.scriptRevision} onClick={()=>{setRunning(true);setError("");void window.aivoraV4.request({kind:"previewDirectorRequest",projectId:snapshot.project.id,revision:snapshot.revision}).then(response=>{if(response.kind==="directorRequestPreview")setResult(response);}).catch(e=>setError(e instanceof Error?e.message:String(e))).finally(()=>setRunning(false));}}>编译当前导演请求</button>{current&&<RequestPreview id={current.requestId} job={current.job}/>} {error&&<p role="alert">{error}</p>}</details>
}
