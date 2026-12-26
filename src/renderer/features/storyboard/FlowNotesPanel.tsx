import { useState } from "react";
import { createPortal } from "react-dom";
import { FlowReceiptSchema, type FlowNotesQuery, type FlowReceipt, type FlowTask } from "@shared/flow-notes";
import type { Shot } from "@shared/types/domain";
import { getDesktopClient } from "../../lib/desktop-client";
import { captureWorkspaceReply, studioSessionToken } from "../../store/studio-session";
import { ModalShell } from "../../components/ui/OverlayShell";

export function FlowNotesPanel({projectId,shot}:{projectId:string;shot:Shot}) {
  return <LocalNotes key={[studioSessionToken(),projectId,shot.episodeId,shot.id].join("/")} projectId={projectId} shot={shot}/>;
}

function LocalNotes({projectId,shot}:{projectId:string;shot:Shot}) {
  const [open,setOpen]=useState(false);
  const [tasks,setTasks]=useState<FlowTask[]>([]);
  const [busy,setBusy]=useState(false);
  const [message,setMessage]=useState("");
  const reply=captureWorkspaceReply();
  async function request(change?:FlowNotesQuery["change"]) {
    if (busy || !reply.active()) return;
    setBusy(true);
    setMessage("");
    try {
      const result=await getDesktopClient().exportExternalShotPack({projectId,episodeId:shot.episodeId,flowNotes:{shotId:shot.id,change}});
      if (!reply.active()) return;
      if(result.ok && result.tasks) setTasks(result.tasks);
      setMessage(result.ok && change ? "已保存手填记录，未触发任何生成或关联。" : result.message);
    }catch{setMessage("请重新读取本机记录。");}
    finally{setBusy(false);}
  }
  return <>
    <button type="button" className="text-[11px] hover:underline" data-testid="local-flow-notes"
      onClick={()=>{setOpen(true);setTasks([]);void request();}}>网页待核单</button>
    {open && createPortal(<ModalShell open onClose={()=>setOpen(false)} disableClose={busy} ariaLabel="本镜网页待核单">
      <div className="max-h-[85vh] overflow-y-auto p-4 space-y-3 text-xs">
        <div className="flex items-center gap-3"><strong>Flow · {shot.title}</strong>
          <button type="button" className="btn-secondary" disabled={busy} onClick={()=>void request()}>重读本机记录</button>
          <button type="button" disabled={busy} onClick={()=>setOpen(false)}>关闭</button></div>
        <p>每次单镜导出各记一单，仅存本机当前目录记录。关联回片与网页回执分开。未接网页查询，未核实前请勿重发。</p>
        <p>仅填写代号，勿填邮箱、密钥或网址。字母、中文、数字及 . _ - 可用。留空即未知，零点需明确填写。修订保留旧记录。</p>
        <output>{busy?"正在核对…":message}</output>
        {!busy && !tasks.length && <p>未读到本镜本机记录。</p>}
        {tasks.map(task=><Receipt key={task.id+"/"+task.revision} task={task} disabled={busy}
          onSave={receipt=>void request({taskId:task.id,revision:task.revision,receipt})}/>)}
      </div>
    </ModalShell>,document.body)}
  </>;
}

const labels={unknown:"待核", "not-sent":"未提交",submitted:"已提交",returned:"已回片"};
function Receipt({task,disabled,onSave}:{task:FlowTask;disabled:boolean;onSave:(receipt:FlowReceipt)=>void}) {
  const [entry,setEntry]=useState<FlowReceipt>(task.receipt??{status:"unknown",slotsChecked:false,contextChecked:false});
  const valid=FlowReceiptSchema.safeParse(entry).success;
  return <details className="rounded border p-2 space-y-2">
    <summary className="cursor-pointer">{new Date(task.createdAt).toLocaleString()} · {task.id.slice(0,8)} ·
      手填 {labels[task.receipt?.status??"unknown"]} · {task.receipt?.credits??"未知"} 点 ·
      {task.linkedVersions?.length?" 手工关联 v"+task.linkedVersions.join("、v"):" 未见关联候选"}</summary>
    <p>本机计划 {task.model} · {task.seconds} 秒 · 原文 {task.promptSha.slice(0,12)} · 包 {task.manifestSha.slice(0,12)}</p>
    <p>{task.slots.join(" · ")||"无图片"} · 手填修订 {task.revision} {task.updatedAt && new Date(task.updatedAt).toLocaleString()}</p>
    <fieldset disabled={disabled} className="grid grid-cols-2 gap-2">
      <label>网页状态
        <select className="bg-[var(--bg-inset)]" value={entry.status} onChange={e=>setEntry({...entry,status:e.target.value as FlowReceipt["status"]})}>
          {Object.entries(labels).map(([key,value])=><option key={key} value={key}>{value}</option>)}
        </select></label>
      {([["account","账号代号"],["project","项目代号"],["remoteId","外部任务号"]] as const).map(([key,label])=>
        <label key={key}>{label}<input type="text" className="w-full bg-[var(--bg-inset)]" maxLength={128}
          value={entry[key]??""} onChange={e=>setEntry({...entry,[key]:e.target.value||undefined})}/></label>)}
      {([["output","输出编号"],["credits","网页记录点数"]] as const).map(([key,label])=>
        <label key={key}>{label}<input type="number" min={0} step={1} className="w-full bg-[var(--bg-inset)]"
          value={entry[key]??""} onChange={e=>setEntry({...entry,[key]:e.target.value===""?undefined:Number(e.target.value)})}/></label>)}
      <label><input type="checkbox" checked={entry.slotsChecked} onChange={e=>setEntry({...entry,slotsChecked:e.target.checked})}/> 我已核对实际槽位</label>
      <label><input type="checkbox" checked={entry.contextChecked} onChange={e=>setEntry({...entry,contextChecked:e.target.checked})}/> 我已核对项目附加指令</label>
      <button type="button" className="btn-secondary" disabled={!valid} onClick={()=>onSave(entry)}>保存手填记录</button>
      {!valid && <p role="alert">请核对代号与非负整数。</p>}
    </fieldset>
  </details>;
}
