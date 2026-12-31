import {useEffect,useState} from "react";
import type {Snapshot} from "../app/contracts";
import {GROUP_CUT_LIMITS as limits,type GroupCutRequest,type GroupCutResult} from "../app/group-cut-contract";
import {TICKS_PER_SECOND} from "../timeline";

export function GroupCutReview({snapshot,assetId,busy}:{snapshot:Snapshot;assetId:string;busy:boolean}){
 const [request,setRequest]=useState<GroupCutRequest>();
 const [result,setResult]=useState<GroupCutResult&{url?:string}>();
 const [message,setMessage]=useState("");
 const current=request?.projectId===snapshot.project.id&&request.revision===snapshot.revision&&request.episodeId===snapshot.production.activeEpisodeId&&request.assetId===assetId;
 const asset=snapshot.assets.find(a=>a.id===assetId);
 const supported=!!asset?.durationTick&&asset.durationTick<=limits.durationSeconds*TICKS_PER_SECOND&&asset.byteLength<=limits.bytes;
 useEffect(()=>{
  if(!request||!current)return;
  let live=true;
  void window.aivoraV4.request(request).then(response=>{
   if(!live)return;
   if(response.kind==="groupCuts"&&response.requestId===request.requestId&&response.projectId===request.projectId&&response.revision===request.revision&&response.episodeId===request.episodeId&&response.assetId===request.assetId){setResult(response);setMessage("");}
   else setMessage("切点候选已取消或失效。");
  }).catch(error=>{if(live)setMessage(error instanceof Error?error.message:String(error));});
  return()=>{live=false;void window.aivoraV4.request({kind:"releaseGroupCuts",projectId:request.projectId,revision:request.revision,requestId:request.requestId}).catch(()=>{});};
 },[request,current]);
 const pending=current&&!result&&!message;
 const review=current?result?.review:undefined;
 function start(){
  setResult(undefined);setMessage("");
  setRequest({kind:"groupCuts",projectId:snapshot.project.id,revision:snapshot.revision,episodeId:snapshot.production.activeEpisodeId!,assetId,requestId:crypto.randomUUID()});
 }
 function clear(){setRequest(undefined);setResult(undefined);setMessage("");}
 return <div className="candidate-row">
  <p className="hint">本地分析只建议画面变化较大的时间点。闪光、运动可能误报，渐变和其他切点可能遗漏；不判断剧情、匹配节拍、登记或采用。请仍人工核对。</p>
  <div className="row wrap"><button disabled={busy||!supported||pending} onClick={start}>分析切点候选</button>{current&&<button onClick={clear}>{pending?"取消切点分析":"清除切点证据"}</button>}</div>
  {!supported&&<p className="hint">本地分析限60秒、256MiB、3600帧和约4K像素数量；仍可手动登记。</p>}
  {pending&&<p role="status">正在核对原片解码帧和相邻画面…</p>}
  {current&&message&&<p role="status">{message}</p>}
  {review&&<div>
   <p role="status">已扫描 {review.nativeFrameCount} 个原片帧；FFmpeg scdet 阈值 {review.threshold}，共 {review.totalCandidates} 个候选{review.totalCandidates>review.candidates.length?`，仅显示分数最高的 ${review.candidates.length} 个（按时间排序）`:""}。{!review.candidates.length?"未发现候选不代表没有切点。":""}</p>
   <p className="hint">原片真实 PTS 时间基 {review.nativeTimeBase.num}/{review.nativeTimeBase.den}，首帧 PTS {review.firstPts}。源帧从0计数；秒数仅供阅读，实际切点以整数 PTS 为准。{asset?.provenance?.kind==="vfr-cfr"?"当前分析的是已明确导入的 CFR 工作副本，不是 VFR 原片。":""}</p>
   {result?.url&&review.sheet&&<><img src={result.url} alt="切点前后真实原片相邻画面对照" onError={()=>setMessage("相邻画面证据已无法读取，请重新分析后核对。")} style={{maxWidth:"100%",height:"auto"}}/><p className="hint">画面从左到右、从上到下编号（从1计）：{review.sheet.tileFrames.map((frame,i)=>`${i+1}=源帧${frame}`).join(" · ")}</p></>}
   {review.candidates.map(c=><div key={c.sourceFrame} className="candidate-row">
    <strong>源帧 {c.sourceFrame} · {(Number(c.relativeTickNumerator)/Number(c.relativeTickDenominator)/TICKS_PER_SECOND).toFixed(6)}s · 分数 {c.score.toFixed(3)}</strong>
    <p>实际 PTS {c.nativePts} · 前/后相邻画面 {c.beforeTile+1} / {c.afterTile+1} · {c.projectFrame===null?"与项目时间格无可核实的精确帧对应，不自动舍入":`精确对应项目源帧 ${c.projectFrame}`}</p>
   </div>)}
  </div>}
 </div>;
}
