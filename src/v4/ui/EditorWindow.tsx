import {useState} from "react";
import type {RevisionEdit,Snapshot} from "../app/contracts";
import {currentDirectorProposal} from "../film";
import {JoinWindow} from "./JoinWindow";
import {assertWindowSourceAllowed,originalSpan,replaceWindow,solveSourceWindow,ticksPerFrame,type VideoRenderSpan,type WindowEdit} from "../timeline";

interface Props{
  snapshot:Snapshot;
  span:VideoRenderSpan;
  frame:number;
  disabled:boolean;
  edit(edit:RevisionEdit,description:string):void;
}
function integer(raw:string|undefined){return raw?.trim()?Number(raw):NaN;}

export function EditorWindow(props:Props){
  const {snapshot,span,disabled,edit}=props;
  const shotId=span.shotId;
  const pair=snapshot.timeline.tracks.find(t=>t.kind==="video")?.clips.filter(c=>c.shotId===shotId);
  return <>
    {shotId&&pair?.length===2&&<JoinWindow snapshot={snapshot} shotId={shotId} pair={pair} disabled={disabled} edit={edit}/>}
    <SingleWindow {...props}/>
  </>;
}

/** A proposal lives only on this revision. Nothing is submitted until the author
 * confirms the exact windows. Main recomputes, verifies and journals it as one operation. */
function SingleWindow({snapshot,span,frame,disabled,edit}:Props){
  const {production,timeline,assets}=snapshot;
  const step=ticksPerFrame(timeline.frameRate);
  const prior=production.takes.find(t=>t.id===span.takeId);
  const selected=production.takeSelections.find(t=>t.shotId===span.shotId);
  const proposal=currentDirectorProposal(snapshot.film);
  const [pick,setPick]=useState("");
  const [fields,setFields]=useState<Record<string,string>>({start:"0",end:String(span.outputFrames)});
  const [approved,setApproved]=useState(false);
  const [reviewedCut,setReviewedCut]=useState(false);
  function set(name:string,value:string){
    setFields({...fields,[name]:value});setApproved(false);setReviewedCut(false);
  }
  function number(key:string,label:string,initial?:number){
    return <label className="field">{label}<input type="number" min={0} step={1}
      value={fields[key]??initial??""} onChange={e=>set(key,e.target.value)}/></label>;
  }
  if(!prior||!proposal||!selected||selected.takeId!==prior.id)return null;
  const choices=production.takes.filter(t=>t.shotId===prior.shotId&&t.id!==prior.id);
  const parent=assets.find(a=>a.id===prior.assetId);
  const current=originalSpan(span);
  const take=choices.find(t=>t.id===pick);
  const source=assets.find(a=>a.id===take?.assetId);
  const available=take?Math.floor((take.sourceOutTick-take.sourceInTick)/step):0;
  const targetStart=integer(fields.start),targetEnd=integer(fields.end),length=targetEnd-targetStart;
  const anchors=["a","b"].flatMap(k=>fields[k]||fields[k+"t"]?[{source:integer(fields[k]),target:integer(fields[k+"t"])}]:[]);
  const attempt=fields.contact==="reviewed"?{id:fields.attempt??"",first:integer(fields.first),end:integer(fields.stop)}:undefined;
  const request={available,length,anchors,attempt,usableStart:integer(fields.lo??"0"),usableEnd:integer(fields.hi??String(available))};
  const uncut=solveSourceWindow(request);
  const cut=!uncut.ok&&reviewedCut?{at:integer(fields.at),skip:integer(fields.skip),continuityReviewed:true as const}:undefined;
  const answer=solveSourceWindow({...request,cut});
  const sourceStart=integer(fields.source??(answer.ok?String(answer.min):""));
  const localFrame=frame-span.outputStartFrame;
  const invalid=(t:(typeof choices)[number])=>{
    if(t.stageGuide)return "有专用指导片合同";
    if(t.staleReason||t.proposalId!==proposal.id||t.scriptRevision!==proposal.scriptRevision||t.outlineId!==proposal.outlineId)return "已过期";
    try{assertWindowSourceAllowed(snapshot.film.revisionCards,t,assets,production.takes);return "";}
    catch(error){return error instanceof Error?error.message:String(error);}
  };
  let problem="",prepared:WindowEdit|undefined;
  if(selected.locked)problem="镜头已锁定。";
  else if(!take||!source||!parent)problem=choices.length?"请选择已有可用片段。":"没有其它已登记候选。";
  else if(invalid(take))problem=invalid(take);
  else if(!answer.ok)problem=answer.reason+(answer.gap?` 相差 ${answer.gap} 帧。`:"");
  else if(fields.contact!=="none"&&fields.contact!=="reviewed")problem="请明确本段是否有必须完整保留的接触或动作。";
  else if(production.episodeOverlays?.some(o=>o.episodeId===production.activeEpisodeId&&o.document.clips.length))problem="请先核对已绑定画面的叠加轨。";
  else if(!approved)problem="请核对素材使用范围与实际画面。";
  else{
    const command:WindowEdit={
      clipId:span.clipId,priorTakeId:prior.id,priorSha256:parent.sha256,takeSha256:source.sha256,sourceApproved:true,
      contact:fields.contact,targetStart,targetEnd,sourceStart,anchors,usableStart:request.usableStart,
      usableEnd:request.usableEnd,...(attempt?{attempt}:{}),...(cut?{cut}:{}),
    };
    try{replaceWindow(timeline,prior,take,assets,command);prepared=command;}
    catch(e){problem=e instanceof Error?e.message:String(e);}
  }
  return <details className="panel" data-testid="editor-window">
    <summary>原速选段 · 保声换画</summary>
    <p className="hint">按项目帧率计数，零起，终点不含。镜内帧相对当前片段，候选帧相对登记入点。只替换解锁区，邻镜、原声音源、配音和字幕时钟保留。可撤销。</p>
    <fieldset disabled={disabled||!!selected.locked}>
      <div className="row wrap">
        {number("start","镜内解锁起帧")}{number("end","镜内解锁终点")}
        <button onClick={()=>set("start",String(localFrame))}>从播放头开始</button>
        <button onClick={()=>set("end",String(localFrame+1))}>含播放头这一帧结束</button>
      </div>
      <label className="field">候选片段<select value={pick} onChange={e=>{
        setPick(e.target.value);setApproved(false);setReviewedCut(false);
        setFields({start:fields.start??"",end:fields.end??""});
      }}>
        <option value="">选择其它候选</option>
        {choices.map(t=><option key={t.id} value={t.id} disabled={!!invalid(t)}>
          {assets.find(a=>a.id===t.assetId)?.name??t.id} · {t.id.slice(0,8)} {invalid(t)}
        </option>)}
      </select></label>
      {take&&<>
        <small>候选 {available} 帧 · 原文件起点 {take.sourceInTick/step} · {source?.sha256.slice(0,12)}</small>
        <div className="row wrap">{number("lo","可信段起帧",0)}{number("hi","可信段终点",available)}</div>
        <label className="field">必须保留的连续表演<select value={fields.contact??""} onChange={e=>set("contact",e.target.value)}>
          <option value="">未核实</option><option value="reviewed">同一次接触、带动至停稳</option><option value="none">无此要求</option>
        </select></label>
        {fields.contact==="reviewed"&&<div className="row wrap">
          <label className="field">尝试标识<input value={fields.attempt??""} onChange={e=>set("attempt",e.target.value)}/></label>
          {number("first","候选动作起帧")}{number("stop","候选动作终点")}
        </div>}
        <details><summary>对齐原声 · 可选两个声点</summary>
          <small>填入候选动作帧和相对解锁起点的声音帧。两个声点必须同时对齐。</small>
          {["a","b"].map((k,i)=><div className="row wrap" key={k}>{number(k,`动作 ${i+1}`)}{number(k+"t",`声音 ${i+1}`)}</div>)}
        </details>
        {!uncut.ok&&<details><summary>单窗无解 · 仅试一次内切</summary>
          <p>{uncut.reason}</p>
          <div className="row wrap">{number("at","解锁段内切点")}{number("skip","向后跳过帧数")}</div>
          <label><input type="checkbox" checked={reviewedCut} onChange={e=>{setReviewedCut(e.target.checked);setApproved(false);}}/>
            同一次尝试，已核对机位、动作方向、遮挡、服装、知情和原声。内切不穿过连续动作。</label>
        </details>}
        {answer.ok&&<><div className="row wrap">{number("source",`源起帧（可选 ${answer.min}–${answer.max}）`,answer.min)}</div>
          <p>用候选 {answer.splice?`[${sourceStart}, ${sourceStart+answer.splice.at}) 和 [${sourceStart+answer.splice.at+answer.splice.skip}, ${sourceStart+length+answer.splice.skip})`:`[${sourceStart}, ${sourceStart+length})`}
            替换当前片段 [{targetStart}, {targetEnd})。片段外保持不变。{span.nativeAudio?.gain?`原声沿用 ${assets.find(a=>a.id===current.assetId)?.name??current.assetId}`:"继续沿用当前声音设置"}。本地剪辑不发单。</p>
          <label><input type="checkbox" checked={approved} onChange={e=>setApproved(e.target.checked)}/>
            已核对使用许可、未否决、完整动作、剪点和原声。</label></>}
      </>}
      {problem&&<p role="status">{problem}</p>}
      <button disabled={!prepared} onClick={()=>{
        if(!prepared||!take)return;
        if(window.confirm(`原速替换片段 [${targetStart}, ${targetEnd})，保留当前声音和两侧画面？可撤销。`))
          edit({type:"adoptShotTake",takeId:take.id,fixedWindow:true,windowEdit:prepared},"局部换画并保留原声");
      }}>确认保声换画</button>
    </fieldset>
  </details>;
}
