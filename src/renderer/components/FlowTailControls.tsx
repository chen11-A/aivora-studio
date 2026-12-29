import { useRef, useState } from "react";
import { readingHint, tailWindow } from "@shared/reading-plan";
import { describeTailEdit,editProblem,type TailEdit,type TailSelection } from "@shared/tail-edit";
import type { GenerationPlan } from "@shared/types/jobs";
import type { ExternalPackExportResult } from "@shared/types/external-pack";
import type { Shot,Take } from "@shared/types/domain";
import { contactLink, contactSide } from "../features/spatial-stage/contact-tail-direction";
import { isPerformanceSheetDraftDirty } from "../features/storyboard/performance-sheet-draft-state";
import { getDesktopClient } from "../lib/desktop-client";
import { useStudioStore } from "../store/useStudioStore";
import { useAiGenerationStore } from "../store/useAiGenerationStore";
import { captureWorkspaceReply } from "../store/studio-session";
import { TailReceiptReview } from "./TailReceiptReview";

export function FlowTailControls({shot,versions,plan,disabled}:{
  shot:Shot;versions:Take[];plan:GenerationPlan;disabled:boolean;
}) {
  const link=contactLink(shot);
  const side=contactSide(shot);
  const [base,setBase]=useState(link?.takeId ?? "");
  const [flowSec,setFlowSec]=useState<3|4>(3);
  const [edit,setEdit]=useState<TailEdit>({mode:"native",startFrame:0});
  const [result,setResult]=useState<ExternalPackExportResult>();
  const [busy,setBusy]=useState(false);
  const submitting=useRef(false);
  const reply=captureWorkspaceReply();
  const source=versions.find(t=>t.id===base);
  const problem=editProblem(shot,flowSec,edit);
  const tail=tailWindow(shot);
  const mismatch=!!link && (link.takeId!==base || link.sourceSha!==source?.mediaSha256 || link.frame!== (tail?.locked??0)-1);
  const receipt=result?.tailReceipt;
  const blocked=disabled || busy || !!problem || !source?.mediaSha256 || mismatch;
  const detail=(choice:TailEdit)=>tail ? describeTailEdit(choice,flowSec,tail.locked/24,tail.total/24,
    (tail.total-tail.hold)/24) : "";
  async function submit(reviewId?:string) {
    if (blocked || submitting.current || !source?.mediaSha256 || (reviewId && receipt?.reviewId!==reviewId)) return;
    const fresh=()=>{
      const s=useStudioStore.getState();
      const current=s.workspace?.shots.find(t=>t.id===shot.id);
      return reply.active() && s.activeEpisodeId===shot.episodeId && (!s.activeShotId || s.activeShotId===shot.id) &&
        useAiGenerationStore.getState().pendingPlan===plan && current?.updatedAt===shot.updatedAt && current &&
        s.saveState!=="saving" && s.saveState!=="error" && !isPerformanceSheetDraftDirty(shot.id) &&
        contactSide(current)===side && contactLink(current)===link;
    };
    if (!fresh()) {setResult({ok:false,message:"作品、标定或计划已变，请保存后重新预览。"});return;}
    setBusy(true);submitting.current=true;
    try {
      const selection:TailSelection={side,flowSec,takeId:source.id,sourceSha:source.mediaSha256,
        edit,calibrationSha:link?.calibrationSha,reviewId};
      const response=await getDesktopClient().exportExternalShotPack({projectId:plan.projectId,episodeId:shot.episodeId,
        confirmedVideoPlan:plan,tailRepair:selection});
      setResult(fresh()?response:{ok:false,message:"交接依据已变，请重新核对；勿使用上次目录。"});
    }catch{setResult({ok:false,message:"预览或导出未完成，请重新核对。"});}
    finally {submitting.current=false;setBusy(false);}
  }
  return <details data-testid="tail-repair-options" className="rounded-lg bg-[var(--bg-inset)] p-2">
    <summary className="cursor-pointer font-medium">保留前段，只补拍末两拍</summary>
    <p className="my-2">从保留段最后一帧接到目标图。仅用下方核准的原文和两张图，原声和选版不动。只支持 24 帧原速整镜。</p>
    {link ? <p>已绑定 3D 对照 v{source?.versionNumber} · 原片第 {link.frame} 帧 · {link.sourceSha.slice(0,12)}。
      {link.edgeSeen?"压边已人工标记。":"压边未知，画框不能代替书页。"}换底片请回预演重新标定。</p>
      : <p>未绑定 3D 标定，请明确选择基底视频。不会默认取当前采用版。</p>}
    {side && <p>预演抽向为画{side==="left"?"左":"右"}，请在首尾图核对夹点位移。</p>}
    <fieldset disabled={busy || disabled} className="space-y-2">
      <select aria-label="保留前段的基底视频" className="mr-2 bg-[var(--bg-inset)]" value={source?.id??""}
        disabled={!!link} onChange={e=>{setBase(e.target.value);setResult(undefined);}}>
        <option value="" disabled>请选择视频</option>
        {versions.map(t=><option key={t.id} value={t.id}>v{t.versionNumber} · {t.isSelected?"当前":"候选"} · {t.mediaSha256?.slice(0,12)}</option>)}
      </select>
      <select className="bg-[var(--bg-inset)]" value={flowSec} aria-label="末段生成时长"
        onChange={e=>{setFlowSec(e.target.value==="4"?4:3);setEdit({mode:"native",startFrame:0});setResult(undefined);}}>
        <option value="3">生成 3 秒</option><option value="4">生成 4 秒</option>
      </select>
      <p className="text-[var(--accent-amber-text)]">{readingHint(shot,flowSec)}</p>
      <label className="block"><input type="radio" checked={edit.mode==="native"} onChange={()=>{
        setEdit({mode:"native",startFrame:0});setResult(undefined);}}/> 原速取窗 · {detail(edit.mode==="native"?edit:{mode:"native",startFrame:0})}</label>
      {tail && edit.mode==="native" && <label>回片起帧
        <input type="range" min={0} max={Math.max(0,flowSec*24-tail.available)} step={1} value={edit.startFrame}
          onChange={e=>{setEdit({mode:"native",startFrame:Number(e.target.value)});setResult(undefined);}}/>
        {edit.startFrame} · 仅裁回片，保留段不变
      </label>}
      <label className="block"><input type="radio" checked={edit.mode==="fit"} onChange={()=>{
        setEdit({mode:"fit"});setResult(undefined);}}/> 我同意整段变速适配 · {detail({mode:"fit"})}</label>
      {mismatch && <p role="alert">标定底片或保留源帧已变，请重新标定。</p>}
      {problem && <p role="alert">{problem}</p>}
      <button type="button" className="btn-secondary" data-testid="preview-flow-tail" disabled={blocked}
        onClick={()=>void submit()}>选择尾图，预览末两拍</button>
      {receipt && <TailReceiptReview key={receipt.reviewId??result?.outputDir} receipt={receipt}
        approve={receipt.reviewId && !blocked ? ()=>void submit(receipt.reviewId) : undefined}/>}
      {result?.ok && result.outputDir && <button type="button" className="btn-secondary"
        onClick={()=>void getDesktopClient().revealPathInFolder(result.outputDir!).catch(()=>undefined)}>定位末段文件</button>}
    </fieldset>
    <p role="status">{busy?"正在核对…":result?.message} {result?.localTaskId && "本机待核单 "+result.localTaskId.slice(0,8)}</p>
    <p>仅在 Flow 网页确认两槽、规格、额外指令和点数。下载后用本包清单关联，按核准窗口生成静音候选。</p>
  </details>;
}
