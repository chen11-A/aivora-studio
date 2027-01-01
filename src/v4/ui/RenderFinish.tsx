import {useState} from "react";
import type {DesktopResponse} from "../app/contracts";
import type {RenderAnswer,RenderRequest} from "../app/render-contract";

type File=Extract<DesktopResponse,{kind:"export"}>;
type Output<K>=Extract<RenderAnswer,{kind:K}>;
const usd=(v:number)=>"$"+(v/1e6).toFixed(3);
const choices={pull:"减缓夹纸前段微动，保留触纸与持续抽出时点",reveal:"先看读信者，再随抬头拉开至双人画面",
  matte:"检测上下黑边并柔化延拓，保留原宽",level:"原混音两遍响度校正，目标 −16 LUFS，真峰不高于 −1 dBTP"};

export function RenderFinish({file,disabled}:{file:File;disabled:boolean}){
  const [busy,setBusy]=useState(false),[status,report]=useState("");
  const [frames,setFrames]=useState<Output<"renderFrames">>();
  const [quote,setQuote]=useState<Output<"renderQuote">>();
  const [answer,setAnswer]=useState<Output<"renderOpinion">>();
  const [output,setOutput]=useState<Output<"renderFile">>();
  const [agree,setAgree]=useState(false);
  const [question,edit]=useState("观察取信前纸边上部、下部相对书页的变化。结合早先柜台关系、留读到反应镜，评价陈伯是否突兀。分别提出保留原声、剪点和纸面文字的现有素材剪法。");
  const [opts,setOpts]=useState({pull:false,reveal:false,matte:false,level:false});
  const base={kind:"renderPass" as const,projectId:file.projectId,revision:file.revision,sha256:file.sha256};
  const locked=busy||disabled;
  async function run(r:RenderRequest){
    if(locked)return;
    setBusy(true);setQuote(undefined);setAgree(false);
    report(r.action==="finish"?"正在处理画面和声音，等待编码复核…":r.action==="confirm"?"本次审片已确认，请勿重复提交…":"仅在本机核对…");
    try{
      const result=await window.aivoraV4.request(r);
      if(result.kind==="cancelled"){report("已取消，原版不变。");return;}
      if(result.kind==="renderFrames")setFrames(result);
      else if(result.kind==="renderQuote")setQuote(result);
      else if(result.kind==="renderOpinion")setAnswer(result);
      else if(result.kind==="renderFile")setOutput(result);
      else throw Error("未取得当前试剪的结果。");
      report("");
    }catch(e){report((e instanceof Error?e.message:"试剪核对失败")+(r.action==="confirm"?" 请先核对原单，勿重发。":""));}
    finally{setBusy(false);}
  }
  return <section className="stack-8" style={{overflowWrap:"anywhere"}}>
    <strong>试剪复审与精剪 · {file.sha256.slice(0,12)}</strong>
    {!frames&&<button type="button" disabled={locked} onClick={()=>void run({...base,action:"inspect"})}>从试剪成片取帧 · 仅本机</button>}
    {frames&&<><div style={{display:"grid",gridTemplateColumns:"repeat(4,minmax(0,1fr))",gap:6}}>
      {frames.frames.map(f=><div key={f.id}><img src={f.image} alt={f.id} style={{width:"100%"}}/><small>{f.id}</small></div>)}</div>
      {!answer&&<><label>给 GPT 的成片复审重点<textarea value={question} maxLength={600} disabled={locked}
        onChange={e=>{edit(e.target.value);setQuote(undefined);setAgree(false);}}/></label>
        <button type="button" disabled={locked||!question.trim()} onClick={()=>void run({...base,action:"quote",question})}>
          核对成片审片报价 · 不上传</button></>}
      {quote&&<article className="stack-8"><strong>{quote.account} · {quote.provider} · {quote.model} · {quote.count} 张成片静帧</strong>
        <span>新单 {quote.requestId.slice(0,12)} · 本笔 {usd(quote.cost)}，含旧预占 {usd(quote.old)} 共 {usd(quote.total)}。
          本地上限，可能实付。原单 {quote.oldIds.map(x=>x.slice(0,8)).join(" / ")} 均不重发、不核销。只发上列静帧与下列文字。到期 {new Date(quote.expires).toLocaleTimeString()}。</span>
        <details><summary>查看发出的完整文字</summary>{quote.prompt}</details>
        {quote.message?<p>{quote.message}</p>:<><label><input type="checkbox" disabled={locked} checked={agree}
          onChange={e=>setAgree(e.target.checked)}/>已核对上述画面、预占和本次费用，只批准这次独立审片</label>
          <button type="button" disabled={locked||!agree} onClick={()=>void run({...base,action:"confirm",consent:true,digest:quote.digest,limit:quote.total})}>
            提交一次成片审片 {usd(quote.cost)}</button></>}
      </article>}
      {answer&&<article><strong>GPT 成片复审 · {answer.opinion.outcome}</strong>
        {answer.opinion.findings.map((f,i)=><p key={i}>{f.kind==="fact"?"观察":"建议"} · {f.text} {f.frameIds.join(" ")}</p>)}<small>{answer.note}</small></article>}
    </>}
    <strong>本机自动精剪 · 单独另存，不改选版</strong>
    <small>适用于 640×360、30 fps 的取信试剪。前两项会改变局部取样和构图。边缘补画不能还原画外内容。启用响度校正后声音波形会改变。</small>
    {(Object.keys(choices) as (keyof typeof choices)[]).map(k=><label key={k}><input type="checkbox" checked={opts[k]} disabled={locked}
      onChange={e=>setOpts({...opts,[k]:e.target.checked})}/>{choices[k]}</label>)}
    <button type="button" disabled={locked||!Object.values(opts).some(Boolean)} onClick={()=>void run({...base,action:"finish",...opts})}>按勾选项另存本机精剪</button>
    {status&&<p role="status">{status}</p>}
    {output&&<div><p>上次精剪 · {output.path} · {output.note} · {output.sha256.slice(0,12)}</p>
      {output.url&&<video key={output.url} controls src={output.url} preload="metadata" style={{maxWidth:"100%"}}
        onLoadedMetadata={e=>{if(file.trialReview?.status==="ready")e.currentTarget.currentTime=Math.max(0,file.trialReview.window.first/30-11);}}/>}</div>}
  </section>;
}
