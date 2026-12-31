import { useState } from "react";
import type { Snapshot } from "../app/contracts";
import type { ExtraDesktopResponse } from "../app/extra-contracts";
import type { ShotTake } from "../production/types";
import type { MarkDraft } from "../production/window-comparison";
import { ticksPerFrame, TICKS_PER_SECOND } from "../timeline";

interface Props {
  snapshot:Snapshot;
  take:ShotTake;
  change(value:MarkDraft):void;
}

/** Retain native PTS in the contact sheet. Only a precise mapping may prefill
 * a project-grid in-point. The editor still verifies and labels every phase. */
export function WindowObservation({snapshot,take,change}:Props) {
  const [result,show]=useState<Extract<ExtraDesktopResponse,{kind:"observation"}>>();
  const [points,setPoints]=useState("");
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const step=ticksPerFrame(snapshot.timeline.frameRate);
  const asset=snapshot.assets.find(a=>a.id===take.assetId);
  const from=take.sourceInTick, to=take.sourceOutTick;
  async function extract(){
    setBusy(true);setError("");show(undefined);
    try {
      const frames=points.trim()?points.trim().split(/[、,，\s]+/u).map(Number):[];
      const keyTicks=frames.map(f=>take.sourceInTick+f*step);
      if(frames.length>3||frames.some(f=>!Number.isSafeInteger(f)||f<0)||keyTicks.some(t=>t<from||t>=to))
        throw Error("请填可抽范围内最多三个整数帧号。");
      const receipt=await window.aivoraV4.request({kind:"observe",projectId:snapshot.project.id,
        revision:snapshot.revision,selection:{purpose:"take-review",takeId:take.id,
          registeredWindow:true,...(frames.length?{keyTicks}:{})}});
      if(receipt.kind==="cancelled")return;
      if(receipt.kind!=="observation")throw Error("未取得原片采样。");
      const {basis}=receipt.manifest, t=basis.targets[0];
      if(receipt.projectId!==snapshot.project.id||receipt.revision!==snapshot.revision||
        basis.projectId!==snapshot.project.id||basis.revision!==snapshot.revision||basis.purpose!=="take-review"||
        !t||!asset||t.takeId!==take.id||t.assetId!==take.assetId||t.shotId!==take.shotId||t.sha256!==asset.sha256||
        t.sourceInTick!==from||t.sourceOutTick!==to||t.role!=="alternate"||t.clipId!==undefined)
        throw Error("候选、裁点或工程已变化，不能沿用这组帧。");
      show(receipt);
    } catch(e){setError(e instanceof Error?e.message:String(e));}
    finally{setBusy(false);}
  }
  return <details>
    <summary>从候选实帧标记同一次动作</summary>
    <small>本地导出接触表。可抽范围 [{(from-take.sourceInTick)/step}, {(to-take.sourceInTick)/step})，
      按完整登记窗取帧，采样间的动作须回看原片。</small>
    <div className="row wrap">
      <label>候选帧号（最多三个）<input value={points} onChange={e=>setPoints(e.target.value)} placeholder="用逗号分隔，可留空"/></label>
      <button disabled={busy} onClick={()=>void extract()}>{busy?"正在取帧…":"选目录并抽取实帧"}</button>
    </div>
    {error&&<p role="status">{error}</p>}
    {result&&<>
      <img className="observation-sheet" alt="本版实际采样" src={result.url}/>
      {result.manifest.frames.map(f=>{
        const at=(f.sourceTick-take.sourceInTick)/step;
        const [num,den]=f.timeBase.split("/").map(BigInt);
        const aligned=Number.isSafeInteger(at)&&at>=0&&num&&den&&
          (BigInt(f.pts)-BigInt(f.firstPts))*num*BigInt(TICKS_PER_SECOND)===BigInt(f.sourceTick)*den;
        return <div key={f.id} className="row wrap">
          <small>{f.id} · 原片 {f.frameIndex} 帧 · {(f.sourceTick/TICKS_PER_SECOND).toFixed(4)} 秒</small>
          {aligned?<><strong>候选 {at}</strong>
            <button onClick={()=>change({contact:"reviewed",first:String(at)})}>接触</button>
            <button onClick={()=>change({contact:"reviewed",pull:String(at)})}>平移</button>
            <button onClick={()=>change({contact:"reviewed",held:String(at)})}>停稳</button>
            <button onClick={()=>change({contact:"reviewed",end:String(at+1)})}>保留至此</button></>:
            <small>未对齐项目帧格，请人工核实。</small>}
        </div>;
      })}
    </>}
  </details>;
}
