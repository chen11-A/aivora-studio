import {useState} from "react";
import type {DesktopResponse,Snapshot} from "../app/contracts";
import {TrialPlayback} from "./TrialPlayback";
import {RenderFinish} from "./RenderFinish";
import type {LetterResponse} from "../app/letter-motion";
import {assertWindowSourceAllowed,compileTimeline,ticksToSeconds} from "../timeline";
import {currentAssetCandidates,currentDirectorProposal} from "../film";
import {trialPlan} from "../app/letter-trial";
import {shadowLayer} from "../app/letter-trial";

type Props={snapshot:Snapshot;clipId:string;disabled:boolean};
const sec=(n:number)=>n.toFixed(3)+" 秒";
const delta=(n:number)=>(n>=0?"+":"")+sec(n);

function candidatesFor(snapshot:Snapshot,clipId:string){
  const {timeline,production,assets,film}=snapshot;
  const clip=timeline.tracks.find(t=>t.kind==="video")?.clips.find(c=>c.id===clipId);
  const plan=currentDirectorProposal(film);
  const shot=plan?.shots.find(s=>s.id===clip?.shotId);
  const current=production.takeSelections.find(s=>s.shotId===clip?.shotId);
  if(!plan||!shot||!clip?.takeId||!current||current.takeId!==clip.takeId||current.locked)return [];
  const adopted=production.takes.find(t=>t.id===clip.takeId);
  if(!adopted||adopted.sourceInTick!==clip.sourceInTick||adopted.sourceOutTick!==clip.sourceOutTick)return [];
  const refs=currentAssetCandidates(film);
  const seen=new Set([assets.find(a=>a.id===clip.assetId)?.sha256]);
  return production.takes.filter(t=>t.shotId===shot.id).flatMap((take,i)=>{
    const asset=assets.find(a=>a.id===take.assetId);
    if(take.staleReason||take.stageGuide||take.proposalId!==plan.id||take.outlineId!==plan.outlineId||
       take.scriptRevision!==film.scriptRevision||!asset?.sha256||asset.kind!=="video"||seen.has(asset.sha256)||
       !asset.durationTick||take.sourceOutTick>asset.durationTick||
       take.sourceInTick!==clip.sourceInTick||take.sourceOutTick!==clip.sourceOutTick||
       take.referenceCandidateIds.some(id=>!refs.some(c=>c.id===id&&shot.referenceEntityIds.includes(c.entityId))))return [];
    try{assertWindowSourceAllowed(film.revisionCards,take,assets,production.takes);}catch{return [];}
    seen.add(asset.sha256);
    return [{take,sha:asset.sha256,label:`#${i+1} · ${asset.name} · SHA256 ${asset.sha256.slice(0,12)}`}];
  });
}

export function LetterMotion({snapshot,clipId,disabled}:Props){
  return <Meter key={JSON.stringify([snapshot.project.id,snapshot.revision,clipId])}
    snapshot={snapshot} clipId={clipId} disabled={disabled}/>;
}
function Meter({snapshot,clipId,disabled}:Props){
  const projectId=snapshot.project.id,revision=snapshot.revision;
  const options=candidatesFor(snapshot,clipId);
  const [selected,select]=useState("");
  const candidate=options.find(o=>o.take.id===selected);
  const [exporting,setExporting]=useState(false);
  const [result,setResult]=useState<LetterResponse>();
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  async function measure(){
    if(busy||disabled||exporting||(selected&&!candidate))return;
    setBusy(true);setError("");setResult(undefined);
    try{
      const r=await window.aivoraV4.request({kind:"letterMotion",projectId,revision,clipId,
        ...(candidate?{candidateTakeId:candidate.take.id}:{})});
      if(r.kind!=="letterMotion"||r.projectId!==projectId||r.revision!==revision||r.clipId!==clipId||
         r.candidateTakeId!==candidate?.take.id||candidate&&(r.takeId!==candidate.take.id||
           r.sha256!==candidate.sha||r.assetId!==candidate.take.assetId||r.shotId!==candidate.take.shotId||
           r.sourceInTick!==candidate.take.sourceInTick||r.sourceOutTick!==candidate.take.sourceOutTick))
        throw Error("作品、修订、候选或片段不符，请重新测量。");
      setResult(r);
    }catch(e){setError(e instanceof Error?e.message:"无法读取原片。");}
    finally{setBusy(false);}
  }
  return <details>
    <summary>取信镜头 · 原片纸边测量</summary>
    <p>适用于稳定俯拍、深色木桌上向左抽出的亮信纸。请先确认左半画面中下部能看到纸边。镜头移动、反光或手部遮挡可能误判。</p>
    <label className="field">纸边测量来源
      <select aria-label="纸边测量来源" value={selected} disabled={disabled||busy||exporting}
        onChange={e=>{select(e.target.value);setResult(undefined);setError("");}}>
        <option value="">当前已采用原片</option>
        {options.map(o=><option key={o.take.id} value={o.take.id}>{o.label}</option>)}
      </select>
    </label>
    <small>只列本镜等长、来源不同的有效候选。测量和试剪不切换采用版。</small>
    <button type="button" disabled={busy||disabled||exporting||!!selected&&!candidate} onClick={()=>void measure()}>
      {busy?"正在测量…":candidate?"测量所选候选":"测量已采用原片"}</button>
    {error&&<p role="alert">{error}</p>}
    {result&&<Report data={result}/>}
    {result?.rehearsal && result.session && (result.motion.status==="measured"||result.mainPull?.status==="measured") &&
      <Trial key={JSON.stringify([result.session,result.takeId,result.sha256])} snapshot={snapshot} data={result} disabled={disabled||busy}
        running={exporting} run={setExporting}/>}
  </details>;
}
function Report({data:r}:{data:LetterResponse}){
  const m=r.motion, at=(i:number)=>(r.first+i)/r.fps;
  const main=m.status==="unknown"?r.mainPull:undefined;
  const range=(values:number[])=>values.map(i=>sec(at(i))).join(" 至 ");
  return <div role="status">
    <p>原片 {r.width}×{r.height} · {r.fps.toFixed(3)} fps · 版本 {r.takeId} · SHA256 {r.sha256.slice(0,12)}</p>
    <p>源窗 {sec(ticksToSeconds(r.sourceInTick))} 至 {sec(ticksToSeconds(r.sourceOutTick))}（不含末端），取源帧 {r.first}–{r.last}（从 0 计）。</p>
    {m.status==="unknown"?<p>纸边动作未知。{m.reason}</p>:<>
      <p>纸边左移约 {((m.from-m.to)*r.width/640).toFixed(1)} 原片像素，约占画宽 {((m.from-m.to)/6.4).toFixed(1)}%。</p>
      <p>首次持续左移 {sec(at(m.start))}，停稳 {sec(at(m.stable))}，末段保持 {m.holdFrames} 源帧。</p>
      <p>多阈值范围 · 首动 {range(m.startRange)}，停稳 {range(m.stableRange)}。</p>
      {r.rehearsal&&<p>实测减排练 · 首动 {delta(at(m.start)-r.rehearsal.startSec)}，停稳 {delta(at(m.stable)-r.rehearsal.stopSec)}。</p>}
    </>}
    {main?.status==="unknown"&&<p>持续主运动也无法核实。{main.reason}</p>}
    {main?.status==="measured"&&<>
      <p>另测持续主运动。第 {r.first+main.earlyFrame} 帧（{sec(at(main.earlyFrame))}）已见微移，
        主运动前偏移约 {main.driftPx.toFixed(1)} 像素（按宽 640 采样）。真实首动仍未知。</p>
      <p>持续主运动从第 {r.first+main.start} 帧（{range(main.startRange)}）开始，
        第 {r.first+main.stable} 帧（{range(main.stableRange)}）停稳，保持 {main.holdFrames} 源帧。不能据此判定首动达标。</p>
    </>}
    {r.rehearsal&&<p>排练对应原片 · 开始 {sec(r.rehearsal.startSec)}，结束 {sec(r.rehearsal.stopSec)}。</p>}
    <p>{r.comparisonNote}</p>
    <p>建议观察原片 {r.observeSec.map(sec).join("、")}。只测亮边，不判定抓握或文字可读性，不改选版。</p>
  </div>;
}

function Trial({snapshot,data,disabled,running,run}:{snapshot:Snapshot;data:LetterResponse;disabled:boolean;
  running:boolean;run(value:boolean):void}) {
  const [useMainPull,chooseMain]=useState(false);
  const main=data.motion.status==="unknown"&&data.mainPull?.status==="measured";
  const requireTouch=!!data.candidateTakeId||main;
  const [status,setStatus]=useState("");
  const [saved,setSaved]=useState<Extract<DesktopResponse,{kind:"export"}>>();
  const [approved,approve]=useState(false);
  const [shadowSha,setShadowSha]=useState("");
  const [touch,mark]=useState("");
  const [entry,changeEntry]=useState("");
  const [waitForStable,wait]=useState(true);
  const plan=compileTimeline(snapshot.timeline);
  const span=plan.videoSpans.find(s=>s.clipId===data.clipId);
  if(!span || !data.session) return null;
  const timing={...(useMainPull?{useMainPull:true}:{}),
    ...(touch.trim()?{touchFrame:/^\d+$/.test(touch.trim())?Number(touch):NaN}:{}),
    ...(entry.trim()?{entryFrame:/^\d+$/.test(entry.trim())?Number(entry):NaN}:{}),waitForStable};
  const fields=<fieldset disabled={disabled||running} className="stack-8">
    <legend>只用于试剪的动作依据</legend>
    {main&&<label><input type="checkbox" checked={useMainPull}
      onChange={e=>{chooseMain(e.target.checked);approve(false);setStatus("");setSaved(undefined);}}/>
      我已核对先前微移，仅按持续主运动试排，首动仍待核</label>}
    {data.rehearsal?.touchSec!==undefined&&<label className="field">
      原片首次触纸帧号（从 0 计，{requireTouch?"必填":"可留空"}） · 排练 {sec(data.rehearsal.touchSec)}
      <input type="text" inputMode="numeric" value={touch} placeholder={requireTouch?"请看清本版首次触纸再填":"看清指尖贴上纸边后再标，留空只对齐纸边"}
        onChange={e=>{mark(e.target.value);approve(false);setStatus("");setSaved(undefined);}}/>
    </label>}
    {data.rehearsal?.touchSec!==undefined&&<label className="field">
      接前镜的画面入点（原片帧号，可留空）
      <input type="text" inputMode="numeric" value={entry} placeholder={"默认第 "+data.first+" 帧。仅在看过前镜末帧和本镜留缝后填写"}
        onChange={e=>{changeEntry(e.target.value);approve(false);setStatus("");setSaved(undefined);}}/>
    </label>}
    <label><input type="checkbox" checked={waitForStable}
      onChange={e=>{wait(e.target.checked);approve(false);setStatus("");setSaved(undefined);}}/> 取各组测量中最晚的停稳帧，给细小余动留出时间</label>
  </fieldset>;
  if(requireTouch&&data.rehearsal?.touchSec===undefined)return <p role="alert">请先核实并保存包含首次触纸时点的排练。</p>;
  if(main&&!useMainPull||requireTouch&&!touch.trim())return <>{fields}<p>请先核实本版动作依据，再试排。</p></>;
  const source=data.candidateTakeId?{...span,assetId:data.assetId,sourceInTick:data.sourceInTick,sourceOutTick:data.sourceOutTick}:span;
  let settings;
  try { settings=trialPlan(data,plan.frameRate,source,timing); }
  catch(e){ return <div className="stack-8">{fields}<p role="alert">{e instanceof Error?e.message:"请复核动作窗。"}</p></div>; }
  const {mapping,speeds,basis}=settings;
  const layer=data.candidateTakeId?shadowLayer(snapshot,span.outputStartFrame,span.outputStartFrame+span.outputFrames):undefined;
  const followShadow=!!layer&&shadowSha===layer.sha256;
  const trial={session:data.session,clipId:data.clipId,basis,...timing,
    ...(followShadow?{shadowOverlaySha:shadowSha}:{}),
    ...(data.candidateTakeId?{candidateTakeId:data.candidateTakeId,confirmCandidate:true}:{})};
  async function exportTrial() {
    if(disabled||running||!approved)return;
    run(true);setSaved(undefined);setStatus("正在导出并复测成片，工程选版保持不变…");
    try {
      const r=await window.aivoraV4.request({kind:"export",projectId:data.projectId,revision:data.revision,letterTrial:trial});
      if(r.kind==="cancelled"){setStatus("已取消，原片不变。");return;}
      if(r.kind!=="export"||r.projectId!==data.projectId||r.revision!==data.revision)
        throw Error("未能核对当前版本的试剪结果。");
      setSaved(r);
      setStatus("已单独导出整集试剪（未采用） · "+r.path+" · "+ticksToSeconds(r.durationTick).toFixed(3)+
        " 秒 · SHA256 "+r.sha256+(r.qcError?" · 质检提示 "+r.qcError:""));
    }catch(err){setStatus(err instanceof Error?err.message:"试剪失败，请核对原片。");}
    finally{run(false);approve(false);}
  }
  return <div className="stack-8">
    {fields}
    <strong>按排练节拍试剪 · 只导出对照</strong>
    {mapping.touch&&<p>手动触纸标记 · 原片第 {data.first+mapping.touch.source} 帧对齐成片本镜第 {mapping.touch.output} 帧。</p>}
    <p>镜内从零计。{main?"持续主运动起点":"首动"}和停稳从所选源窗第 {mapping.sourceStart}、{mapping.sourceStable} 帧映射到成片本镜第 {mapping.outputStart}、{mapping.outputStable} 帧。
      {mapping.touch?"接近、贴纸、平抽、停留":"准备、平抽、停留"}依次为 {speeds.map(v=>v.toFixed(2)+"×").join(" / ")}。</p>
    {mapping.leadInOffset?<p>仅本次试剪从原片第 {data.first+mapping.leadInOffset} 帧入画，略去开头 {mapping.leadInOffset} 帧。触纸后的取样沿用同一节拍方案，请核对换机位时指尖是否退回或提前触纸。</p>:<p>保留原始首帧。</p>}
    <p>只在本次导出按原帧取样，可能跳帧或重复帧。保留末帧、镜长、原声和邻镜剪点。请复看手指接触、纸声和字幕。不会覆盖工程、切换采用版或付费。</p>
    {layer&&<div className="stack-8">
      <label><input type="checkbox" checked={followShadow} disabled={disabled||running}
        onChange={e=>{setShadowSha(e.target.checked?layer.sha256:"");approve(false);setStatus("");setSaved(undefined);}}/>
        让纸面校字层跟随原片手影</label>
      <small>静图 SHA256 {layer.sha256.slice(0,12)} · 主帧 [{layer.startFrame}, {layer.endFrame})，从 0 计，终点不含。
        请先核对这是纸面校字层。启用后会影响这张叠图覆盖的相邻镜暗部，请复看手影、字迹和两侧接缝。原声不变。</small>
    </div>}
    <label><input type="checkbox" checked={approved} disabled={disabled||running} onChange={e=>approve(e.target.checked)}/>
      {data.candidateTakeId?"保留当前静态叠图、原声和剪点，仅将候选用于本次试剪":"仅试调本镜画面速度，保持原声"}
      {followShadow&&"。已核对校字层与手影作用范围"}</label>
    <button type="button" disabled={!approved||disabled||running} onClick={()=>void exportTrial()}>
      {running?"正在导出试剪…":"另存节拍试剪 MP4"}</button>
    {status&&<p role="status" style={{overflowWrap:"anywhere"}}>{status}</p>}
    {saved&&<TrialPlayback file={saved} disabled={disabled||running}/>}
    {saved?.trialReview?.status==="ready"&&data.candidateTakeId&&
      <RenderFinish key={saved.sha256} file={saved} disabled={disabled||running}/>}
  </div>;
}
