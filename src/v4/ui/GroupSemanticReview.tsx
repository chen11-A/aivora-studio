import {useEffect,useState} from "react";
import type {Snapshot} from "../app/contracts";
import {GROUP_SEMANTIC_LIMITS as limits,type GroupSemanticRequest,type GroupSemanticResult} from "../app/group-semantic-contract";
import {GROUP_CUT_LIMITS as sourceLimits} from "../app/group-cut-contract";
import {TICKS_PER_SECOND} from "../timeline";

export function GroupSemanticReview({snapshot,assetId,shotIds,maxFrame,busy}:{snapshot:Snapshot;assetId:string;shotIds:string[];maxFrame:number;busy:boolean}){
 const [start,setStart]=useState(""),[end,setEnd]=useState("");
 const [requireVulkan,setRequireVulkan]=useState(false);
 const [request,setRequest]=useState<GroupSemanticRequest>();
 const [result,setResult]=useState<GroupSemanticResult&{url:string}>();
 const [message,setMessage]=useState("");
 const asset=snapshot.assets.find(a=>a.id===assetId);
 const validRange=start===""&&end===""||(start!==""&&end!==""&&Number.isSafeInteger(Number(start))&&Number.isSafeInteger(Number(end))&&Number(start)>=0&&Number(end)>Number(start)&&Number(end)<=maxFrame);
 const supported=!!asset?.durationTick&&asset.durationTick<=sourceLimits.durationSeconds*TICKS_PER_SECOND&&asset.byteLength<=sourceLimits.bytes&&shotIds.length>=2&&shotIds.length<=limits.shots;
 useEffect(()=>{
  if(!request)return;
  let live=true;
  void window.aivoraV4.request(request).then(response=>{
   if(!live)return;
   if(response.kind==="groupSemantic"&&response.requestId===request.requestId&&response.projectId===request.projectId&&response.revision===request.revision&&response.episodeId===request.episodeId&&response.assetId===request.assetId&&response.startFrame===request.startFrame&&response.endFrame===request.endFrame&&response.requireVulkan===request.requireVulkan&&response.shotIds.length===request.shotIds.length&&response.shotIds.every((id,index)=>id===request.shotIds[index]))setResult(response);
   else setMessage("剧情匹配候选已取消或失效。");
  }).catch(error=>{if(live)setMessage(error instanceof Error?error.message:String(error));});
  return()=>{live=false;void window.aivoraV4.request({kind:"releaseGroupSemantic",projectId:request.projectId,revision:request.revision,requestId:request.requestId}).catch(()=>{});};
 },[request]);
 const clear=()=>{setRequest(undefined);setResult(undefined);setMessage("");};
 const begin=()=>{setResult(undefined);setMessage("");setRequest({kind:"groupSemantic",projectId:snapshot.project.id,revision:snapshot.revision,episodeId:snapshot.production.activeEpisodeId!,assetId,shotIds:[...shotIds],...(requireVulkan?{requireVulkan:true as const}:{}),requestId:crypto.randomUUID(),...(start===""?{}:{startFrame:Number(start),endFrame:Number(end)})});};
 const pending=!!request&&!result&&!message,review=result?.review;
 return <div className="candidate-row">
  <strong>本地剧情匹配（实验候选）</strong>
  <p className="hint">仅勾选当前确认导演镜头。使用手动安装的官方离线视频实验运行器（Linux x64），不下载模型、不访问API、不使用账户额度。当前云CPU真实测试均超时，完整推理和剧情匹配质量尚未验收；不同电脑也可能超时；稀疏采样会漏掉快速动作，不能核对台词、精确剪点或身份保真。</p>
  <div className="row wrap">
   <label className="field">分析源起帧（可留空）<input aria-label="剧情分析源起帧" type="number" min="0" max={maxFrame-1} value={start} disabled={busy||pending} onChange={e=>{clear();setStart(e.target.value);}}/></label>
   <label className="field">分析源终帧（不含）<input aria-label="剧情分析源终帧" type="number" min="1" max={maxFrame} value={end} disabled={busy||pending} onChange={e=>{clear();setEnd(e.target.value);}}/></label>
   <label><input type="checkbox" aria-label="要求本地 Vulkan GPU" checked={requireVulkan} disabled={busy||pending} onChange={e=>{clear();setRequireVulkan(e.target.checked);}}/>要求本地 Vulkan GPU（不回退 CPU）</label>
   <button disabled={busy||pending||!supported||!validRange} onClick={begin}>选择离线模型并分析剧情候选</button>
   {requireVulkan&&<p className="hint">请选择安装了官方 b13844 Linux x64 Vulkan 运行库和已核验权重的目录。检测不到设备或无法核实模型及视觉投影器上载时停止。本配置尚未通过真实硬件剧情质量验收。</p>}
   {request&&<button onClick={clear}>{pending?"取消剧情分析":"清除剧情候选"}</button>}
  </div>
  {!supported&&<p className="hint">选择2–6个镜头，原片限制60秒/256MiB；仍可不使用模型直接手工登记。</p>}
  {!validRange&&<p className="hint">起、终帧均留空则分析整段；否则须填写合法半开区间。</p>}
  {pending&&<p role="status">核验本地运行库和权重、提取原片实际有序帧并试验推理（最长约4分钟）。可取消；仅切换制作阶段不会中断。</p>}
  {message&&<p role="status">{message}</p>}
  {review&&<div>
   <p role="status">本地模型仅提出候选，{review.samples.length}个真实采样，原片共{review.nativeFrameCount}帧。未证实的节拍不会得到建议范围。原始剪辑和声轨未修改。</p>
   <p className="hint">{review.model.id} · {review.model.runtime} · {(review.model.elapsedMs/1000).toFixed(1)}秒。模型片0.5秒/样本仅用于输入排序；图中为原片帧，不代表真实连续动作或精确切点。{review.sampleSelection==="visual-change-refined"?"已补选视觉变化较明显的采样帧，仍可能漏掉短动作。":review.sampleSelection==="uniform-time-limit"?"额外采样未在时限内完成，已使用核验过的原采样；可缩小分析区间。":""}</p>
   <img src={result?.url} alt="剧情候选实际原片采样画面" style={{maxWidth:"100%",height:"auto"}} onError={()=>setMessage("原片采样证据已无法读取；请重新分析后核对。")}/>
   <p className="hint">采样从左到右、从上到下：{review.samples.map(s=>`${s.id}=原帧${s.sourceFrame}·${(Number(s.relativeTickNumerator)/Number(s.relativeTickDenominator)/TICKS_PER_SECOND).toFixed(3)}s`).join(" · ")}</p>
   {review.orderConflicts.map(c=><p role="status" key={c.expectedBefore+":"+c.expectedAfter}>{c.kind==="reverse"?"可能反序":"可能重叠"}：确认目标 {c.expectedBefore} 应在 {c.expectedAfter} 前，模型报告的原片证据区间{c.kind==="reverse"?"反向":"有重叠"}；请核对是否有合理非线性叙事，不自动重排。</p>)}
   {review.findings.map(f=>{
    const target=review.targets.find(t=>t.key===f.targetKey)!;
    const a=f.firstSample===null?undefined:review.samples[f.firstSample],b=f.lastSample===null?undefined:review.samples[f.lastSample];
    return <div className="candidate-row" key={f.targetKey}><strong>{target.key} · {target.shotTitle} · {target.text} · {f.status==="match"?"可能匹配":f.status==="contradicted"?"可能与目标相反":f.status==="not-audio-verified"?"未核对白":"未证实"}</strong>
     <p>{f.evidence}</p>{a&&b&&<p>首末支持采样 {a.id}–{b.id}（原片帧 {a.sourceFrame}–{b.sourceFrame}，实际 PTS {a.nativePts}–{b.nativePts}）；不是剪辑起终帧。{a.projectFrame===null||b.projectFrame===null?"与项目时间格无精确对应，禁止自动舍入。":`实际采样可核至项目源帧 ${a.projectFrame}–${b.projectFrame}，仍须人工决定半开剪辑区间。`}</p>}
    </div>;
   })}
   <p className="hint">请对照原片并手动填写下方镜头组起终帧；本结果不会自动登记、采用、填入或覆盖任何镜头。</p>
  </div>}
 </div>;
}
