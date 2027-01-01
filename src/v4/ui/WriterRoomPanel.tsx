import { useMemo, useState } from "react";
import type { DesktopRequest, RevisionEdit, Snapshot } from "../app/contracts";
import { activeEntries, writerPreview, type WriterEntry } from "../story/writer-session";
import { directorRunState } from "../story/director-run";
import { writerScript, type WriterDraft } from "../story/writers-room";
import { cueExample } from "../story/staging-notes";
import { checkCues, holdingDirection, timingDirection } from "../story/shot-cues";
import { previewQuoteRepair, recoverableText } from "../story/quote-repair";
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
          <strong>{String(i+1).padStart(2,"0")} {shot.title} · 稿中 {shot.seconds} 秒</strong>
          <p>{shot.location} · {shot.camera} · {shot.focus || "全场"}</p>
          <p>{shot.start} → {shot.action} → {shot.end}</p>
          {shot.line&&<p><b>{shot.speaker}</b> {shot.line}</p>}
          {shot.timing&&<p>{timingDirection(shot)}{shot.timing.speech==="unknown"?"。开口时机未定":""}</p>}
          {shot.props.length>0&&<p>画内道具 {shot.props.join("、")} 首件 {shot.holderIn||"未定"} → {shot.holderOut||"未定"}</p>}
          {!!shot.propCues?.length&&<p>{holdingDirection(shot)}</p>}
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
  if(!res||typeof res!=="object"||!("invalid" in res)&&(
    !Array.isArray(res.analysis)||("shots" in res? !draftRecord(res): !Array.isArray(res.blockers))))
    return <details><summary>记录不完整，查看原始内容</summary><pre>{JSON.stringify(res,null,2)}</pre></details>;
  return <article className="wr-record">
    <strong>{phases[res.round-1]} {entry.model}</strong>
    {"invalid" in res?<div role="alert"><p>收到返回，但不能用于拍摄。{res.invalid}</p>
      <details><summary>保留的返回内容 · 不会重发</summary><pre>{JSON.stringify(res.received,null,2)}</pre></details></div>:
      <><ul>{res.analysis.map((t,i)=><li key={i}>{t}</li>)}</ul>
      {"shots" in res?<DraftTable draft={res} prior={prior}/>:
        <div className="wr-result"><strong>{res.pass?"剧本通过终审，成片仍需审看":"终审退回，暂不采用"}</strong>
          {res.blockers.map((t,i)=><p key={i}>{t}</p>)}</div>}</>}
    {entry.quoteRepair&&<details><summary>本地校正了 {entry.quoteRepair.changes.length} 处文本 · 查看原始回复</summary>
      <pre>{JSON.stringify(entry.quoteRepair,null,2)}</pre></details>}
    <details><summary>核对请求与排练依据</summary>
      <small>模型 {entry.model} · {new Date(entry.createdAt).toLocaleString()}</small>
      <pre>{[entry.requestId,entry.responseId,entry.bodyDigest,entry.stageNotes].filter(Boolean).join("\n")}</pre>
    </details>
  </article>;
}
const defaultBrief="从原文中选择一段完整、适合短剧的关键情节，保留人物关系、重要道具和揭示顺序。用自然中文对白，按原作时代统一美术。";

function draftRecord(r:WriterEntry["result"]|undefined):r is WriterDraft {
  return !!r&&typeof r==="object"&&"shots" in r&&Array.isArray(r.shots)&&r.shots.length>0&&
    r.shots.every(s=>{
      if(!s||!Array.isArray(s.props)||!Array.isArray(s.cast))return false;
      try{checkCues(s);return true;}catch{return false;}
    })&&
    (!r.art||Array.isArray(r.art)&&r.art.every(a=>a&&typeof a.look==="string"&&typeof a.name==="string"));
}

function WriterProcess({entries,past,snapshot:w}:{entries:WriterEntry[];past:WriterEntry[];snapshot:Snapshot}) {
  const first=entries[0]?.result;
  return <>
    {entries.map(e=><RecordView key={e.requestId} entry={e}
      prior={e.result?.round===2&&draftRecord(first)?first:undefined}/>)}
    {past.length>0&&<details><summary>历史原文及编导记录 · {past.length} 份</summary>
      {[...new Set(past.map(e=>e.sourceId))].map(id=><details key={id}><summary>阅读原文</summary>
        <pre>{w.film.scriptSources.find(s=>s.id===id)?.text}</pre></details>)}
      {past.map(e=><RecordView key={e.requestId} entry={e}/>)}</details>}
  </>;
}

export function WriterRoomPanel({snapshot:w,busy,dirty,edit,act}:Props){
  const entries=useMemo(()=>activeEntries(w),[w]);
  const run=useMemo(()=>directorRunState(entries),[entries]);
  const last=entries.at(-1);
  const repair=useMemo(()=>{
    if(!last?.result||typeof last.result!=="object"||!("invalid" in last.result)||
       typeof last.result.invalid!=="string"||!recoverableText(last.result.invalid))return;
    try{return previewQuoteRepair(w);}catch(e){return e instanceof Error?e.message:"不能安全恢复。";}
  },[w,last]);
  const echo=repair&&typeof repair!=="string"&&repair.changes.some(c=>c.field==="action");
  const intent=w.project.intent?.targetDurationSec;
  const [customBrief,setBrief]=useState(defaultBrief);
  const [customSeconds,setSeconds]=useState(String(intent&&Number.isInteger(intent)&&intent>=6&&intent<=90?intent:30));
  // A resumed batch always displays and sends its own frozen brief.
  const brief=last?.brief??customBrief,seconds=last?String(last.targetSeconds):customSeconds;
  const [checked,setChecked]=useState("");
  const [expanded,setExpanded]=useState(false);
  const draft=entries.findLast(x=>draftRecord(x.result));
  const current=JSON.stringify([w.project.id,w.revision,draft?.requestId,last?.requestId]);
  const canStage=run.state==="ready"&&!!draft&&!!last;
  const [adjustment,setAdjustment]=useState({basis:"",text:""});
  const noteText=canStage&&adjustment.basis===current?adjustment.text:"";
  const stagingNotes=noteText.trim();
  const adjust=(value:string)=>{
    setChecked("");
    setAdjustment({basis:current,text:value});
  };
  const preview=useMemo(()=>{
    if(!draft)return;
    try{return writerPreview(w,draft,stagingNotes||undefined);}catch(e){return e instanceof Error?e.message:"排练依据无法恢复。";}
  },[draft,w,stagingNotes]);
  const review=last?.result&&typeof last.result==="object"&&"pass" in last.result ? last.result:undefined;
  const approved=checked===current&&!!draft;
  const locked=dirty||busy;
  const past=(w.film.writers?.entries??[]).filter(e=>!entries.includes(e));
  const good=!!preview&&typeof preview!=="string";
  const ready=run.state==="ready"&&good;
  const blocked=run.state==="blocked"||typeof preview==="string";
  const next=run.next;
  const canRun=run.state==="run"&&!blocked&&!!next;
  const valid=!!brief.trim()&&Number.isInteger(Number(seconds))&&Number(seconds)>=6&&Number(seconds)<=90;
  const request={projectId:w.project.id,revision:w.revision,brief:brief.trim(),targetSeconds:Number(seconds)};
  const approval=<label className="wr-accept">
    <input type="checkbox" disabled={locked||!good} checked={approved&&good} onChange={e=>setChecked(e.target.checked?current:"")}/>
    我已核对第二稿和 3D 机位、持物、出入动作，认可当前排练方案</label>;
  const stage=good&&<section className="wr-preview">
    <div className="row between wrap">
      <h3>{stagingNotes?"本机调整稿":ready?"终审稿":"最近拍摄稿"} · {preview.draft.shots.length} 镜</h3>
      <span>排练 {preview.film.estimatedSeconds.toFixed(2)} 秒 · 目标 {seconds} 秒</span>
    </div>
    <pre className="wr-script">{preview.film.script}</pre>
    {preview.film.warnings.map((v,i)=><p className="wr-warning" key={i}>{v}</p>)}
    {!canRun&&<DraftTable draft={preview.draft}/>}
    <RoomStage key={current} input={preview.input} draft={preview.draft}/>
  </section>;

  return <section className="panel writer-room">
    <div className="row between wrap">
      <h2>AI 编剧与导演</h2>
      <small className={ready?"wr-ok":blocked?"wr-warning":""}>
        {blocked?"需要你判断":stagingNotes?"人工调度待核对":ready?"终审通过，待你采用":last?"已保存进度":"两稿 · 3D 排练 · 独立终审"}
      </small>
    </div>
    {dirty&&<p role="status">请先保存原文，未保存的文字不会外发。</p>}
    {canRun&&<>
      {!last?<div className="wr-fields">
        <label className="field">本段改编要求<textarea aria-label="本段改编要求" value={brief} disabled={locked}
          onChange={e=>setBrief(e.target.value)} maxLength={1600} rows={3}/></label>
        <label className="field">目标秒数<input aria-label="本段目标秒数" type="number" min={6} max={90} step={1}
          value={seconds} disabled={locked} onChange={e=>setSeconds(e.target.value)}/></label>
      </div>:<p role="status">{run.reason} 本段目标 {seconds} 秒。</p>}
      {!valid&&<p className="wr-warning">请填写改编要求，目标时长为 6 到 90 整秒。</p>}
      <div className="wr-launch">
        <button className="primary" disabled={locked||!valid}
          onClick={()=>void act({kind:"autoWriter",...request},"导演正在编剧和审稿")}>
          {last?"继续交给导演":"交给导演"}</button>
        <p className="wr-note">确认费用后，OpenAI 按原文和排练摘要编剧、改稿，最多终审三次。仅发文字，由你决定是否采用。</p>
      </div>
    </>}
    {canStage&&<details key={current} data-testid="writer-staging">
      <summary>拍前调整调度</summary>
      <p className="wr-note">每行填写 镜号|项目|内容。修改后在本机重新排练 3D，台词、镜数和时长保持不变。清空可还原。</p>
      <p className="wr-note">可调站位、道具、起持、落持、起幅、落幅、机位、焦点、景别、表演和造型。站位按画面从左到右列人名，造型写作 人物名=描述。</p>
      <details>
        <summary>动作节点、开口和逐件持物怎么写</summary>
        <p>节点写从镜头开始到动作完成的毫秒数。开口依次写先后、动作序号、镜内毫秒数。之前要先说完，同时在动作中开口，之后等动作完成再开口。时机不明确时只填未定。</p>
        <p>持物用本镜名称对应跨镜固定名称，再写起幅的持有人、手别、状态和落幅的同三项。按人物自身左右手填写，未知填 -。每件物品单列一行。</p>
        <pre>{cueExample}</pre>
      </details>
      <label className="field">本机调度修正
        <textarea aria-label="本机调度修正" rows={5} value={noteText} disabled={locked}
          aria-invalid={blocked} style={{width:"100%",resize:"vertical"}}
          placeholder={"1|机位|站在窗边\n1|站位|吉姆、德拉\n1|起持|德拉\n1|落持|德拉\n1|造型|吉姆=深色旧大衣"}
          onChange={e=>adjust(e.target.value)}/>
      </label>
      <button type="button" disabled={locked||!noteText} onClick={()=>adjust("")}>还原终审稿</button>
    </details>}
    {stagingNotes&&<p className="wr-warning">GPT 只审过原稿。人工调整的调度未经模型审核，请按本次排练核对。</p>}
    {blocked&&<div className="wr-result" role="alert">
      {run.state==="blocked"&&<strong>{run.reason}</strong>}
      {typeof preview==="string"&&<p>{preview}</p>}
      {last?.result&&typeof last.result==="object"&&"invalid" in last.result&&<p>{String(last.result.invalid)}</p>}
      {Array.isArray(review?.blockers)&&!!review.blockers.length&&<ul>{review.blockers.map((v,i)=><li key={i}>{String(v)}</li>)}</ul>}
    </div>}
    {repair&&(typeof repair==="string"?<p role="alert">{repair}</p>:<article className="wr-record">
      <strong>{echo?"从动作描述去除重复对白，原台词、说话人和原单不变":"复用已收回执 · 仅校正大小写、引号与换行"}</strong>
      {repair.changes.map(c=><p key={c.shot}>第 {c.shot} 镜 {c.before} → <b>{c.exact.replace(/\r?\n/g," ↵ ")}</b>{!echo&&<>（原文第 {c.offset+1} 字符）</>}</p>)}
      <button disabled={locked} onClick={()=>edit({type:"repairWriterQuotes",requestId:repair.entry.requestId,
        responseId:repair.entry.responseId,changes:repair.changes},echo?"本地合并重复对白":"本地校正原文短引")}>{echo?"保留一份对白":"按上方原文校正短引"} · 不重发，可撤销</button>
    </article>)}
    {!canRun&&stage}
    {canStage&&last&&draft&&<>
      {approval}
      <button className="primary" disabled={locked||!ready||!approved} onClick={()=>edit({type:"adoptWriterDraft",
        reviewId:last.requestId,draftId:draft.requestId,planReviewed:true,...(stagingNotes?{stagingNotes}:{})},"采用第二稿、分镜和场次调度")}>
        采用第二稿与 3D 调度 · 可撤销</button>
      <p className="wr-note">采用后另存拍摄稿，保留小说原文、现有素材和时间线。</p>
    </>}
    <details className="wr-process" onToggle={event=>setExpanded(event.currentTarget.open)}>
      <summary>{canRun?"查看创作过程与逐轮操作":"查看创作过程与原始记录"}</summary>
      {expanded&&<>
        {last&&<p>本段要求 · {brief} · {seconds} 秒</p>}
        {canRun&&stage}
        {canRun&&next&&<>
          {next===3&&approval}
          <button disabled={locked||!valid||(next===3&&!approved)}
            onClick={()=>void act({kind:"cloudWriter",...request,round:next},phases[next-1]!)}>
            {review?"按退回意见重修第二稿":"第 "+next+" 轮 · "+phases[next-1]} · 先核价</button>
          <p className="wr-note">手动操作仅执行这一轮。每轮先核价，确认后才发送。</p>
        </>}
        <WriterProcess entries={entries} past={past} snapshot={w}/>
      </>}
    </details>
  </section>;
}
