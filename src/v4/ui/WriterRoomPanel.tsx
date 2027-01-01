import { useMemo, useState } from "react";
import type { DesktopRequest, RevisionEdit, Snapshot } from "../app/contracts";
import { activeEntries, writerPreview, type WriterEntry } from "../story/writer-session";
import { writerScript, type WriterDraft } from "../story/writers-room";
import { previewQuoteRepair } from "../story/quote-repair";
import { RoomStage } from "./RoomStage";
import "./writer-room.css";

type Props={
  snapshot:Snapshot; busy:boolean; dirty:boolean;
  act(request:DesktopRequest,description:string):Promise<void>;
  edit(command:RevisionEdit,description:string):void;
};
const phases=["原文分析 · 编剧初稿","3D 排练 · 导演改稿","独立终审"];
function DraftTable({draft,prior}:{draft:WriterDraft;prior?:WriterDraft}){
  return <>
    <details><summary>逐镜核对原文、对白、持物与机位</summary>
      <div className="wr-shots">{draft.shots.map((shot,i)=>
        <article key={i}>
          <strong>{String(i+1).padStart(2,"0")} {shot.title} · {shot.seconds} 秒</strong>
          <p>{shot.location} · {shot.camera} · {shot.focus || "全场"}</p>
          <p>{shot.start} → {shot.action} → {shot.end}</p>
          {shot.line&&<p><b>{shot.speaker}</b> {shot.line}</p>}
          {shot.props.length>0&&<p>画内道具 {shot.props.join("、")} 首件 {shot.holderIn||"未定"} → {shot.holderOut||"未定"}</p>}
          <p>应交代 {shot.reveal||"待核"}{shot.withhold&&" 暂不交代 "+shot.withhold}</p>
          <blockquote>{shot.sourceQuote}</blockquote>
        </article>)}</div>
    </details>
    <details><summary>{prior?"并排读两稿 · 镜次可重排":"阅读完整拍摄稿"}</summary>
      <div className="wr-shots">{prior&&<article><b>初稿</b><pre>{writerScript(prior)}</pre></article>}
        <article><b>第 {draft.round} 稿</b><pre>{writerScript(draft)}</pre></article></div>
    </details>
    {!!draft.art?.length&&<details><summary>人物造型、场景与道具</summary>
      {draft.art.map((item,i)=><p key={i}><b>{item.name}</b> {item.look}</p>)}</details>}
  </>;
}
function RecordView({entry,prior}:{entry:WriterEntry;prior?: WriterDraft}){
  const res=entry.result;
  return <article className="wr-record">
    <strong>{phases[res.round-1]} {entry.model}</strong>
    {"invalid" in res?<div role="alert"><p>收到返回，但不能用于拍摄。{res.invalid}</p>
      <details><summary>保留的返回内容 · 不会重发</summary><pre>{JSON.stringify(res.received,null,2)}</pre></details></div>:
      <><ul>{res.analysis.map((t,i)=><li key={i}>{t}</li>)}</ul>
      {"shots" in res?<DraftTable draft={res} prior={prior}/>:
        <div className="wr-result"><strong>{res.pass?"剧本通过终审，成片仍需审看":"终审退回，暂不采用"}</strong>
          {res.blockers.map((t,i)=><p key={i}>{t}</p>)}</div>}</>}
    {entry.quoteRepair&&<details><summary>本地校正了 {entry.quoteRepair.changes.length} 条原文短引 · 查看原始回复</summary>
      <pre>{JSON.stringify(entry.quoteRepair,null,2)}</pre></details>}
    <details><summary>核对请求与排练依据</summary>
      <small>模型 {entry.model} · {new Date(entry.createdAt).toLocaleString()}</small>
      <pre>{[entry.requestId,entry.responseId,entry.bodyDigest,entry.stageNotes].filter(Boolean).join("\n")}</pre>
    </details>
  </article>;
}
export function WriterRoomPanel({snapshot:w,busy,dirty,edit,act}:Props){
  const entries=activeEntries(w),last=entries.at(-1);
  const repair=useMemo(()=>{
    if(!last||!("invalid" in last.result)||!last.result.invalid.includes("短引无法定位"))return;
    try{return previewQuoteRepair(w);}catch(e){return e instanceof Error?e.message:"不能安全恢复。";}
  },[w,last]);
  const [brief,setBrief]=useState(last?.brief??"从原文中选择一段完整、适合短剧的关键情节，保留人物关系、重要道具和揭示顺序。用自然中文对白，按原作时代统一美术。");
  const [seconds,setSeconds]=useState(String(last?.targetSeconds??w.project.intent?.targetDurationSec??30));
  const [checked,setChecked]=useState("");
  const drafts=entries.filter(x=>"shots" in x.result);
  const draft=drafts.at(-1);
  const preview=useMemo(()=>{
    if(!draft)return;
    try{return writerPreview(w,draft);}catch(e){return e instanceof Error?e.message:"排练依据无法恢复。";}
  },[draft,w]);
  const review=last&&"pass" in last.result ? last.result:undefined;
  const round=!last?1:last.result.round===1?2:last.result.round===2?3:2;
  const current=draft?.requestId??"";
  const approved=checked===current&&!!current;
  const locked=dirty||busy;
  const past=(w.film.writers?.entries??[]).filter(e=>!entries.includes(e));
  const good=preview&&typeof preview!=="string";
  const first=drafts[0]?.result;
  return <section className="panel writer-room">
    <div className="row between wrap"><h2>AI 编剧与导演</h2><small>原文保留 · 两稿 · 三轮审看</small></div>
    <div className="wr-steps">{phases.map((p,i)=>
      <span key={p} className={entries.some(e=>e.result.round===i+1&&!("invalid" in e.result))?"has-result":""}>{i+1} {p}</span>)}</div>
    {dirty&&<p role="status">请保存文本后再核价，未保存的文字不会外发。</p>}
    {past.length>0&&<details><summary>历史原文及编导记录 · {past.length} 份</summary>
      {[...new Set(past.map(e=>e.sourceId))].map(id=><details key={id}><summary>阅读原文</summary>
        <pre>{w.film.scriptSources.find(s=>s.id===id)?.text}</pre></details>)}
      {past.map(e=><RecordView key={e.requestId} entry={e}/>)}</details>}
    <div className="wr-fields">
      <label className="field">本段改编要求<textarea aria-label="本段改编要求" value={brief} disabled={!!last||locked}
        onChange={e=>setBrief(e.target.value)} maxLength={1600} rows={3}/></label>
      <label className="field">目标秒数<input aria-label="本段目标秒数" type="number" min={6} max={90} step={1}
        value={seconds} disabled={!!last||locked} onChange={e=>setSeconds(e.target.value)}/></label>
    </div>
    <p className="wr-note">每轮先看报价，确认后才发送给 OpenAI。包含已保存的原文和改编要求，后续轮次附拍摄稿和本地排练摘要。不会上传视频、图片或音轨。</p>
    {entries.map(e=><RecordView key={e.requestId} entry={e}
      prior={e.result.round===2&&first&&"shots" in first?first:undefined}/>)}
    {repair&&(typeof repair==="string"?<p role="alert">{repair}</p>:<article className="wr-record">
      <strong>复用已收回执 · 仅校正大小写、引号与换行</strong>
      {repair.changes.map(c=><p key={c.shot}>第 {c.shot} 镜 {c.before} → <b>{c.exact.replace(/\r?\n/g," ↵ ")}</b>（原文第 {c.offset+1} 字符）</p>)}
      <button disabled={locked} onClick={()=>edit({type:"repairWriterQuotes",requestId:repair.entry.requestId,
        responseId:repair.entry.responseId,changes:repair.changes},"本地校正原文短引")}>按上方原文校正短引 · 不重发，可撤销</button>
    </article>)}
    {typeof preview==="string"&&<p role="alert">{preview}</p>}
    {good&&<div className="wr-preview">
      <h3>第 {preview.draft.round} 稿 · {preview.draft.shots.length} 镜 · {preview.film.estimatedSeconds.toFixed(2)} 秒</h3>
      {preview.film.warnings.map((v,i)=><p key={i}>{v}</p>)}
      <RoomStage key={current} input={preview.input} draft={preview.draft}/>
    </div>}
    {!(last&&"invalid" in last.result)&&(!draft||good)&&<>
      {good&&(round===3||review?.pass)&&<label className="wr-accept">
        <input type="checkbox" disabled={locked} checked={approved} onChange={e=>setChecked(e.target.checked?current:"")}/>
        我已核对第二稿和 3D 机位、持物、出入动作，认可当前排练方案</label>}
      {review?.pass&&last&&draft?
        <button className="primary" disabled={locked||!approved} onClick={()=>edit({type:"adoptWriterDraft",
          reviewId:last.requestId,draftId:draft.requestId,planReviewed:true},"采用第二稿、分镜和场次调度")}>
          采用第二稿与 3D 调度 · 可撤销</button>:
        <button className="primary" disabled={locked||!brief.trim()||!Number.isInteger(Number(seconds))||Number(seconds)<6||Number(seconds)>90||
          (round===3&&!approved)} onClick={()=>void act({kind:"cloudWriter",projectId:w.project.id,revision:w.revision,
            round,brief:brief.trim(),targetSeconds:Number(seconds)},phases[round-1]!)}>
          {review?"按退回意见重修第二稿":"第 "+round+" 轮 · "+phases[round-1]} · 先核价</button>}
    </>}
    {review?.pass&&<p>采用时新建拍摄稿修订，保留小说原文与原有素材。时间线不自动改动。</p>}
  </section>;
}
