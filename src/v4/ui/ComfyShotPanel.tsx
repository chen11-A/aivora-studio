import {useRef,useState} from "react";
import {currentAssetCandidates,currentDirectorProposal} from "../film";
import type {DesktopResponse,Snapshot} from "../app/contracts";
import type {ComfyDesktopRequest,ComfyReview,WorkflowTicket,LocalJobView} from "../app/comfy-contract";
import {ticksToSeconds} from "../timeline";

export function ComfyShotPanel({snapshot,shotId,busy,locked,onProject}:{snapshot:Snapshot;shotId:string;busy:boolean;locked:boolean;
 onProject(response:Extract<DesktopResponse,{kind:"project"}>):void}){
 const [origin,setOrigin]=useState("http://127.0.0.1:8188");
 const [workflow,setWorkflow]=useState<WorkflowTicket>();
 const [references,setReferences]=useState<Record<string,string>>({});
 const [review,setReview]=useState<ComfyReview>();
 const [jobs,setJobs]=useState<LocalJobView[]>([]);
 const [working,setWorking]=useState(false),[message,setMessage]=useState("");
 const running=useRef(false);
 const shot=currentDirectorProposal(snapshot.film)?.shots.find(s=>s.id===shotId);
 const selected=currentAssetCandidates(snapshot.film).filter(c=>shot?.referenceEntityIds.includes(c.entityId));
 const at={projectId:snapshot.project.id,revision:snapshot.revision};
 const activeWorkflow=workflow?.projectId===at.projectId&&workflow.revision===at.revision?workflow:undefined;
 const activeReview=review?.projectId===at.projectId&&review.revision===at.revision?review:undefined;
 async function execute(request:ComfyDesktopRequest,refresh=false){
  if(running.current)return;running.current=true;setWorking(true);setMessage("");
  try{
   const result=await window.aivoraV4.request(request);
   if(result.kind==="comfyWorkflow"){setWorkflow(result.workflow);setReferences({});setReview(undefined);}
   else if(result.kind==="comfyPrepared"){setReview(result.review);setWorkflow(undefined);}
   else if(result.kind==="comfyJobs"){setJobs(result.jobs.filter(j=>j.shotId===shotId));setMessage(result.message??"已读取本地任务。");if(request.kind==="comfyDispatch")setReview(undefined);}
   else if(result.kind==="cancelled")setMessage("已取消；未批准派发。");
  }catch(error){setMessage(error instanceof Error?error.message:String(error));}
  finally{
   if(refresh)try{const latest=await window.aivoraV4.request({kind:"snapshot"});if(latest.kind==="project"&&latest.snapshot.project.id===at.projectId)onProject(latest);}catch{/* project may have closed */}
   running.current=false;setWorking(false);
  }
 }
 const mapValid=!!activeWorkflow&&activeWorkflow.referenceNodes.every(id=>selected.some(c=>c.id===references[id]))&&new Set(activeWorkflow.referenceNodes.map(id=>references[id])).size===activeWorkflow.referenceNodes.length;
 return <details className="take-panel"><summary>本机 ComfyUI 生成（高级，可选）</summary>
  <p className="hint">仅限您信任的本机实例及已安装合法模型。不下载，不启动 GPU，不远程付费；回片仅进入候选。</p>
  <label className="field">本机地址<input aria-label="镜头 ComfyUI 回环地址" value={origin} onChange={e=>{setOrigin(e.target.value);setReview(undefined);}} disabled={busy||working}/></label>
  <div className="row wrap"><button disabled={busy||working||locked} onClick={()=>void execute({kind:"comfyChooseWorkflow",...at})}>选择 API 工作流 JSON</button>
   <button disabled={busy||working} onClick={()=>void execute({kind:"comfyList",...at,shotId})}>刷新本地任务</button></div>
  {activeWorkflow&&<section><p>{activeWorkflow.name} · 输出节点 {activeWorkflow.outputNode}</p>
   <small>文件 SHA-256：{activeWorkflow.sha256}</small>
   {activeWorkflow.referenceNodes.map(node=><label className="field" key={node}>参考图节点 {node}
    <select aria-label={`参考图节点 ${node}`} disabled={busy||working} value={references[node]??""} onChange={e=>setReferences(old=>({...old,[node]:e.target.value}))}>
     <option value="">选择已采用参考图</option>{selected.map(c=><option key={c.id} value={c.id}>{snapshot.film.outline?.entities.find(e=>e.id===c.entityId)?.name} · {snapshot.assets.find(a=>a.id===c.assetId)?.name}</option>)}
    </select></label>)}
   <p>{activeWorkflow.controlNode?`动态控制节点 ${activeWorkflow.controlNode}：后端按本镜头已绑定舞台和完整帧区间实际渲染 MP4；不使用首帧替代。`:"此工作流没有动态控制视频输入。"}</p>
   <button disabled={busy||working||locked||!mapValid||!origin.trim()} onClick={()=>void execute({kind:"comfyPrepare",...at,ticket:activeWorkflow.ticket,origin:origin.trim(),shotId,
      referenceSlots:activeWorkflow.referenceNodes.map(nodeId=>({nodeId,candidateId:references[nodeId]!}))},true)}>审查请求及本机节点</button>
  </section>}
  {activeReview&&<section className="candidate-row"><strong>准备完成 · 尚未派发</strong><p>{activeReview.shotTitle} · {ticksToSeconds(activeReview.durationTick).toFixed(3)} 秒 · {activeReview.origin}</p>
   <p>已检查安装目录和工作流能力，不代表实际 GPU 推理已通过。请求 {activeReview.requestId.slice(0,16)} · 图 {activeReview.workflowSha256.slice(0,16)}</p>
   {activeReview.guide&&<p>动态控制帧区间 [{activeReview.guide.startFrame}, {activeReview.guide.endFrame}) · {activeReview.guide.width}×{activeReview.guide.height}；已核对控制片 {activeReview.guide.generationFrames} 帧，要求回片同长。{activeReview.guide.tailHoldFrames>0&&`尾部保持 ${activeReview.guide.tailHoldFrames} 帧，仅供生成，回片完整保存但候选仅采用原编辑区间。不改变剪辑或音轨。`}</p>}
   {activeReview.bindings.map(b=><div key={b.nodeId}><small>节点 {b.nodeId} · {b.role==="control-video"?"实际动态 MP4":"参考图"} · {b.name} · {b.sha256.slice(0,16)}</small></div>)}
   <details><summary>完整已审查工作流模板（含提示词）</summary><p className="hint">提交时仅替换已批准受管素材占位和请求专用输出文件前缀。</p><pre style={{whiteSpace:"pre-wrap",overflowWrap:"anywhere",maxHeight:"240px",overflow:"auto"}}>{activeReview.workflowJson}</pre></details>
   <div className="row wrap"><button className="primary" disabled={busy||working||locked} onClick={()=>void execute({kind:"comfyDispatch",...at,requestId:activeReview.requestId},true)}>批准并提交本地任务</button><button onClick={()=>setReview(undefined)}>放弃审查</button></div>
  </section>}
  {jobs.map(job=><section className="candidate-row" key={job.requestId}><small>本地 {job.projectStatus} / {job.state} · {job.nativeId??"尚无原生任务 ID"} · {job.origin}</small>
    <div className="row wrap"><button disabled={busy||working||["candidate","stale","failed","cancelled"].includes(job.state)} onClick={()=>void execute({kind:"comfyPoll",...at,requestId:job.requestId,origin:job.origin},true)}>查询／恢复本任务</button>
    <button disabled={busy||working||job.state!=="accepted"||!job.nativeId} onClick={()=>void execute({kind:"comfyCancel",...at,requestId:job.requestId,origin:job.origin},true)}>定向取消</button></div>
  </section>)}
  {message&&<p role="status" style={{overflowWrap:"anywhere"}}>{message}</p>}
 </details>;
}
