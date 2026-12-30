import {useState} from "react";
import type {Snapshot} from "../app/contracts";
import type {ExtraDesktopResponse} from "../app/extra-contracts";
import {continuityBasis,isCurrentContinuity,type ContinuityStatus} from "../app/continuity-basis";

export function ContinuityReference({snapshot,shotId,busy}:{snapshot:Snapshot;shotId:string;busy:boolean}){
 const [saved,setSaved]=useState<Extract<ExtraDesktopResponse,{kind:"continuityReference"}>>();
 const [checked,setChecked]=useState<{revision:number;status:ContinuityStatus}>();
 const [working,setWorking]=useState(false),[message,setMessage]=useState("");
 const result=saved?.projectId===snapshot.project.id&&saved.receipt.basis.targetShotId===shotId?saved:undefined;
 let reason="";try{continuityBasis(snapshot,shotId);}catch(error){reason=String(error instanceof Error?error.message:error);}
 const current=!!result&&isCurrentContinuity(snapshot,result.receipt.basis);
 async function act(action:"save"|"check"|"open"){
  setMessage("");setWorking(true);
  const scope={projectId:snapshot.project.id,revision:snapshot.revision};
  try{
   const response=await window.aivoraV4.request(action==="check"&&result?{kind:"continuityCheck",...scope,referenceId:result.referenceId}:
     action==="open"?{kind:"continuityOpen",...scope,shotId}:{kind:"continuityReference",...scope,shotId});
   if(response.kind==="continuityReference"){setSaved(response);setChecked({revision:response.revision,status:"current"});}
   else if(response.kind==="continuityOpen"){
    if("receipt" in response){setSaved({...response,kind:"continuityReference"});setChecked({revision:response.revision,status:response.status});}
    else{setSaved(undefined);setChecked(undefined);setMessage(response.message);}
   }else if(response.kind==="continuityCheck"){
    setChecked({revision:response.revision,status:response.status});
    if(response.status==="current"&&result?.referenceId===response.referenceId)setSaved({...result,url:response.url});
   }
  }catch(error){setMessage(error instanceof Error?error.message:String(error));}
  finally{setWorking(false);}
 }
 const status=checked?.status==="damaged"?"文件或原片校验失败":!current||(checked?.status==="historical"&&checked.revision===snapshot.revision)?"历史参照（前镜或剪辑关联已变）":
   checked?.revision===snapshot.revision&&checked.status==="current"?"当前参照 · 已核对文件":"关联仍相同 · 可重新核对文件";
 return <div className="candidate-row">
  {(!reason||result)&&<button disabled={busy||working||!!reason} onClick={()=>void act("save")}>保存已采用前镜的实际末帧参照</button>}
  <button disabled={busy||working} onClick={()=>void act("open")}>打开已保存尾帧校验记录</button>
  {working&&<button onClick={()=>void window.aivoraV4.request({kind:"cancelRender"})}>取消参照处理</button>}
  <p className="hint">仅保存同场相邻前镜原画层在主时间线最后显示的真实 PNG，不含字幕或叠加。换机位仅供人工参考，不代表下一镜首帧或模型已接续。</p>
  {reason&&<small>{reason}</small>}
  {result&&<section data-testid="continuity-reference"><strong>{status}</strong>
   {checked?.status!=="damaged"&&<img className="observation-sheet" src={result.url} alt="实际采用前镜末帧参照"/>}
   <small>前镜「{snapshot.shots.find(shot=>shot.id===result.receipt.basis.previous.shotId)?.title??result.receipt.basis.previous.shotId}」 · {snapshot.assets.find(asset=>asset.id===result.receipt.basis.previous.assetId)?.name??result.receipt.basis.previous.assetId} · 主帧 {result.receipt.basis.displayFrame} · 源帧 {result.receipt.source.index} · SHA256 {result.receipt.png.sha256.slice(0,16)} · {result.directory}</small>
   <button disabled={busy||working} onClick={()=>void act("check")}>重新核对已保存参照</button></section>}
  {message&&<p role="alert">{message}</p>}
 </div>;
}
