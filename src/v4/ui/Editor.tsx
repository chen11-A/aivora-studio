import { useLayoutEffect, useMemo, useRef, useState, type DragEvent } from "react";
import { ticksToSeconds, isRetimed, mapVideoFrame, type RenderPlan, type TimelineDocument } from "../timeline";
import { currentDirectorProposal } from "../film";
import {PortableDelivery} from "./PortableDelivery";
import {HandoffPanel} from "./HandoffPanel";
import {OverlayPanel} from "./OverlayPanel";
import {DissolvePanel} from "./DissolvePanel";
import {overlayTimelineBasis} from "../overlay/domain";
import {RetimePanel} from "./RetimePanel";
import {StageGuidePanel} from "./StageGuidePanel";
import {ObservationPanel,ObservationHistory} from "./ObservationPanel";
import { StageView,StageInspector } from "./StageView";
import {compileSubtitles} from "../subtitles";
import { SubtitlePanel } from "./SubtitlePanel";
import { AudioInspector } from "./AudioInspector";
import { formatTimecode,parseTimecode } from "./timecode";
import { playbackFrame, playbackStartSeconds } from "./playback-clock";
import type { DesktopResponse, RevisionEdit, Snapshot, HandoffFormat } from "../app/contracts";

type Clip = TimelineDocument["tracks"][number]["clips"][number];
type DraggedClip={clipId:string;projectId:string;revision:number;episodeId:string|null|undefined;frame:number;selectedId:string|undefined};
type DropEdge="before"|"after";
const CLIP_DRAG="application/x-aivora-clip";
/** View-local intent, never serialized into a project or provider request. */
export type ReorderFocus = { clipId:string; offsetFrame:number; refreshPreview:boolean };
type Props = {
  snapshot: Snapshot; clips: readonly Clip[]; plan: RenderPlan;
  shotName(id: string): string; selectedClip: string; setSelectedClip(id: string): void;
  importOverlay(kind:"reference"|"video"):void;
  normalizeAudio:boolean;setNormalizeAudio(value:boolean):void;subtitleExport():void;
  frame: number; setFrame(frame: number): void; scrub(frame: number): void; seek(frame: number): Promise<void>;
  preview?: { url: string; frame?: number; startFrame?: number; autoplay?: boolean; session?: number }; rendering: string;
  edit(edit: RevisionEdit, description: string, reorderFocus?:ReorderFocus): void;
  render(kind: "preview" | "export" | "handoff", autoplay?: boolean, format?:HandoffFormat): Promise<void>; cancel(): void; busy: boolean; frameTick: number; quality?:Extract<DesktopResponse,{kind:"export"}>; importAudio():void; handoff?:Extract<DesktopResponse,{kind:"handoff"}>;
};

export function Editor(props: Props) {
  const { clips, plan, snapshot, frameTick, frame } = props;
  const [selectedOverlay,setSelectedOverlay]=useState("");
  const overlayRecord=snapshot.production.episodeOverlays?.find(item=>item.episodeId===snapshot.production.activeEpisodeId);
  const overlayStale=!!overlayRecord&&overlayRecord.timelineBasis!==overlayTimelineBasis(plan);
  const [mode,setMode]=useState<"video"|"stage">("video");
  const [timeDraft,setTimeDraft]=useState<string>();
  const [rollDelta,setRollDelta]=useState("1");
  const video=useRef<HTMLVideoElement>(null);
  const [playing,setPlaying]=useState(false);
  const [programmePlayback,setProgrammePlayback]=useState(0);
  const pauseForAudition=()=>{video.current?.pause();setPlaying(false);};
  const [playError,setPlayError]=useState("");
  const pendingFrame=useRef<number | null>(null);
  const initialReady=useRef(false);
  const [playerReady,setPlayerReady]=useState(false);
  const [trimDraft, setTrimDraft] = useState<{ id: string; revision: number; start: string; end: string }>();
  const [moveDraft,setMoveDraft]=useState<{id:string;revision:number;value:string}>();
  const dragged=useRef<DraggedClip|undefined>(undefined);
  const [dropMark,setDropMark]=useState<{clipId:string;edge:DropEdge}>();
  const clearDrag=()=>{dragged.current=undefined;setDropMark(undefined);};
  const mapping=mapVideoFrame(plan,frame);
  const selected = clips.find(clip=>clip.id===mapping?.span.clipId)??clips.find(clip => clip.id === props.selectedClip) ?? clips[0];
  const selectedSpan=plan.videoSpans.find(span=>span.clipId===selected?.id);
  const locate=(next:number)=>{ video.current?.pause(); if(mode==="stage")props.scrub(next);else void props.seek(next); };
  const movie=mode==="video"&&props.preview?.frame===undefined?props.preview:undefined;
  function startPlayer(element:HTMLVideoElement){
    setProgrammePlayback(current=>current+1);
    void element.play().catch(error=>{if(video.current===element)setPlayError(`无法播放：${String(error)}`);});
  }
  useLayoutEffect(()=>{
    const element=video.current;
    setPlaying(false);setPlayError("");setPlayerReady(false);initialReady.current=false;
    if(!element||!movie)return;
    let stopped=false;let callback=0;
    pendingFrame.current=movie.startFrame??0;
    const onFrame=(_now:number,metadata:VideoFrameCallbackMetadata)=>{
      if(stopped||video.current!==element)return;
      const presented=playbackFrame(metadata.mediaTime,plan.frameRate,plan.totalFrames,pendingFrame.current,initialReady.current);
      // The browser may present frame zero before its initial nonzero seek has
      // decoded. It must not replace the user's current master frame.
      if(presented!==null){
        pendingFrame.current=null;props.setFrame(presented);
      }
      callback=element.requestVideoFrameCallback(onFrame);
    };
    callback=element.requestVideoFrameCallback(onFrame);
    return()=>{stopped=true;element.pause();element.cancelVideoFrameCallback(callback);};
  },[movie,plan.totalFrames,plan.frameRate.num,plan.frameRate.den,props.setFrame]);
  function preparePlayer(element:HTMLVideoElement){
    if(!movie||video.current!==element)return;
    const target=movie.startFrame??0;
    // Select inside the target presentation interval to avoid floating-point
    // conversion placing an exact rational boundary on the preceding frame.
    const seconds=playbackStartSeconds(target,plan.frameRate);
    if(target!==0){element.currentTime=seconds;}
    else {initialReady.current=true;setPlayerReady(true);if(movie.autoplay)startPlayer(element); }
  }
  const duration = ticksToSeconds(plan.totalTicks);
  const cursorPct = plan.totalFrames ? (frame + 0.5) / plan.totalFrames * 100 : 0;
  const sourceLabel = selected ? snapshot.assets.find(a => a.id === selected.assetId)?.name : undefined;
  const trimmedStart = selected?.sourceInTick ?? 0;
  const trimmedEnd = selected?.sourceOutTick ?? 0;
  const draft = trimDraft?.id === selected?.id && trimDraft?.revision === snapshot.revision
    ? trimDraft : undefined;
  const start = draft?.start ?? String(trimmedStart / frameTick);
  const end = draft?.end ?? String(trimmedEnd / frameTick);
  const setDraft = (key: "start" | "end", value: string) => {
    if (selected) setTrimDraft({ id: selected.id, revision: snapshot.revision, start, end, [key]: value });
  };
  const validTrim = start.trim() !== "" && end.trim() !== "" && Number.isSafeInteger(Number(start)) &&
    Number.isSafeInteger(Number(end)) && Number(start) >= 0 && Number(end) > Number(start) &&
    (Number(start) * frameTick !== trimmedStart || Number(end) * frameTick !== trimmedEnd);
  const selectedIndex = clips.findIndex(clip => clip.id === selected?.id);
  const subtitleDoc=snapshot.production.subtitleDocuments.find(item=>item.episodeId===snapshot.production.activeEpisodeId)?.document;
  const subtitlePlan=subtitleDoc?compileSubtitles(subtitleDoc,plan):undefined;
  const subtitleIssues=subtitlePlan?.issues??[];
  const adoptedPlan = currentDirectorProposal(snapshot.film);
  const episodeShots=adoptedPlan?.shots.filter(shot=>snapshot.scenes.find(scene=>scene.id===shot.sceneId)?.episodeId===snapshot.production.activeEpisodeId)??[];
  const coveredShots = episodeShots.filter(shot => clips.some(clip => (clip.shotId??clip.id) === shot.id)).length ;
  const historicalClips = adoptedPlan ? clips.some(clip => !episodeShots.some(shot => shot.id === (clip.shotId??clip.id))) : false;
  const draftWarning = adoptedPlan && (coveredShots < episodeShots.length || historicalClips)
    ? `当前剪辑已采用 ${coveredShots}/${episodeShots.length} 个计划镜头${historicalClips ? "，含旧计划视频" : ""}。导出仅包含当前时间线，不代表完整成片。`
    : snapshot.film.adoptedProposalId && !adoptedPlan
      ? "当前剧本已修改，旧剪辑仍可预览和导出，但不是当前剧本的完整成片。" : undefined;
  const markers = useMemo(() => Array.from({ length: 6 }, (_, i) => duration * i / 5), [duration]);
  const adjacentTransition=(id:string)=>plan.transitions.some(item=>item.leftClipId===id||item.rightClipId===id);
  // Moving a placement is an insertion at its final ordinal, not a swap of
  // media identities or a change to the scene's authored performance.
  function orderAt(target:number,from=selectedIndex):string[]|undefined{
    if(from<0||!Number.isSafeInteger(target)||target<0||target>=clips.length||target===from)return;
    const ids=clips.map(clip=>clip.id);const [id]=ids.splice(from,1);ids.splice(target,0,id!);
    if(plan.transitions.every(item=>ids.indexOf(item.rightClipId)===ids.indexOf(item.leftClipId)+1))return ids;
  }
  const targetValue=moveDraft?.id===selected?.id&&moveDraft?.revision===snapshot.revision?moveDraft.value:String(selectedIndex+1);
  const targetOrdinal=targetValue.trim()===""?NaN:Number(targetValue)-1;
  function moveTo(target:number,from=selectedIndex,follow=true){
    const ids=orderAt(target,from),span=plan.videoSpans.find(item=>item.clipId===clips[from]?.id);
    if(!ids||!span||props.busy)return;
    video.current?.pause();
    props.edit({type:"reorder",clipIds:ids},"调整镜头顺序",follow?{
      clipId:span.clipId,offsetFrame:from===selectedIndex?Math.max(0,Math.min(frame-span.outputStartFrame,span.outputFrames-1)):0,
      refreshPreview:mode==="video"&&!props.rendering,
    }:undefined);
    setMoveDraft(undefined);
  }
  useLayoutEffect(()=>{dragged.current=undefined;setDropMark(undefined);},[snapshot.project.id,snapshot.revision,snapshot.production.activeEpisodeId]);
  const canDrag=!props.busy&&!props.rendering&&clips.length>1;
  function beginDrag(event:DragEvent<HTMLButtonElement>,clipId:string){
    if(!canDrag){event.preventDefault();return;}
    video.current?.pause();
    dragged.current={clipId,projectId:snapshot.project.id,revision:snapshot.revision,episodeId:snapshot.production.activeEpisodeId,frame,selectedId:selected?.id};
    event.dataTransfer.setData(CLIP_DRAG,clipId);event.dataTransfer.effectAllowed="move";
  }
  function dropAt(event:DragEvent<HTMLButtonElement>,clipId:string){
    const drag=dragged.current;
    if(!canDrag||!drag||drag.projectId!==snapshot.project.id||drag.revision!==snapshot.revision||drag.episodeId!==snapshot.production.activeEpisodeId)return;
    const from=clips.findIndex(clip=>clip.id===drag.clipId),index=clips.findIndex(clip=>clip.id===clipId);
    if(from<0||index<0)return;
    const bounds=event.currentTarget.getBoundingClientRect();
    const edge:DropEdge=event.clientX<bounds.left+bounds.width/2?"before":"after";
    const boundary=index+(edge==="after"?1:0),target=boundary-(from<boundary?1:0);
    if(orderAt(target,from))return {drag,from,target,edge};
  }
  function dragOver(event:DragEvent<HTMLButtonElement>,clipId:string){
    const intent=dropAt(event,clipId);
    if(intent){event.preventDefault();event.dataTransfer.dropEffect="move";
      setDropMark(old=>old?.clipId===clipId&&old.edge===intent.edge?old:{clipId,edge:intent.edge});
    }else{event.dataTransfer.dropEffect="none";setDropMark(undefined);}
  }
  function dropClip(event:DragEvent<HTMLButtonElement>,clipId:string){
    const intent=dropAt(event,clipId);
    const own=intent&&event.dataTransfer.getData(CLIP_DRAG)===intent.drag.clipId;
    clearDrag();
    if(!own||!intent)return;
    event.preventDefault();
    // A newer seek or selection during the drag owns the playhead, not the
    // earlier drag-start focus. App also guards seeks after the edit is sent.
    moveTo(intent.target,intent.from,intent.drag.frame===frame&&intent.drag.selectedId===selected?.id);
  }
  return <section className="editor stage-content">
    <div className="stage-head"><div><p className="eyebrow">04 / EDIT</p><h1>剪辑 <span className="subtle">· 整集</span></h1><p>精确帧预览、非破坏性裁切、单步撤销和实际 MP4。</p></div>
      <div className="row"><button disabled={!!props.rendering || !plan.totalFrames || overlayStale} onClick={() => {video.current?.pause();setMode("video");void props.render("preview");}}>预览整集</button>
        <label className="row"><input type="checkbox" aria-label="导出统一响度" checked={props.normalizeAudio} onChange={e=>props.setNormalizeAudio(e.target.checked)}/>响度统一 -16 LUFS</label><button className="primary" disabled={!!props.rendering || !plan.totalFrames || overlayStale} onClick={() => void props.render("export")}>导出 MP4</button>
        {props.rendering && <button onClick={props.cancel}>取消渲染</button>}</div></div>
    {!!subtitleIssues.length&&<p className="hint" role="alert">字幕有 {subtitleIssues.length} 项待复核问题；请打开字幕面板。失效素材的旧字幕不会被烧录。</p>}
    {overlayStale&&<p className="hint" role="alert">V2 叠加记录待重新绑定：实际画面预览和导出已阻止，请在时间线下方 V2 面板处理。</p>}
    {draftWarning && <p className="hint" role="alert">{draftWarning}</p>}
    <HandoffPanel plan={plan} snapshot={snapshot} blockedSubtitles={!!subtitlePlan?.cues.length||subtitleIssues.some(issue=>issue.severity==="error")}
      blockedOverlay={overlayStale||!!overlayRecord?.document.clips.length} busy={props.busy||!!props.rendering} receipt={props.handoff}
      onExport={format=>void props.render("handoff",false,format)}/>
    {props.quality&&<details className="panel qc-panel" data-testid="qc-report"><summary>导出技术 QC · 修订 {props.quality.revision}{props.quality.revision===snapshot.revision?"":"（历史结果）"}</summary><p className="hint">实际导出文件：{props.quality.path}。技术检测不代表创作、口型或表演通过。</p>{props.quality.qcError?<p role="alert">QC 未完成：{props.quality.qcError}</p>:props.quality.qc?<>{props.quality.loudness&&<p data-testid="loudness-result">响度处理：{props.quality.loudness.status==="normalized"?"实测已处理":"静音保留"} · AAC 实测 {props.quality.loudness.delivery.integratedLufs??"未测得"} LUFS · {props.quality.loudness.withinTargets?"目标范围内":"超出目标范围"}</p>}<p>技术结果：{({pass:"技术检测通过",warning:"有警告",fail:"技术检测未通过"})[props.quality.qc.technicalStatus]} · 创作未审查</p><p>综合响度 {props.quality.qc.loudness.integratedLufs??"未测得"} LUFS / 真峰 {props.quality.qc.loudness.truePeakDbtp??"未测得"} dBTP</p>{props.quality.qc.issues.map((issue,index)=><p key={index}>{issue.message}</p>)}<pre>{JSON.stringify(props.quality.qc,null,2)}</pre></>:<p>QC 尚未验证</p>}</details>}
    <div className="edit-top">
      <section className="panel monitor">
        <div className="row monitor-tabs"><button aria-pressed={mode==="video"} onClick={()=>{setMode("video");void props.seek(frame);}}>实际视频</button><button aria-pressed={mode==="stage"} onClick={()=>{video.current?.pause();setPlaying(false);props.scrub(frame);setMode("stage");}}>3D 代理</button></div>
        <div className="viewer">
          {mode==="stage"?<StageView snapshot={snapshot} plan={plan} frame={frame} edit={props.edit} busy={props.busy}/>:props.preview ? props.preview.frame !== undefined
            ? <img data-frame={props.preview.frame} src={props.preview.url} alt="实际解码预览帧" />
            : <video key={props.preview.session} ref={video} preload="auto" src={props.preview.url} aria-label="整集真实视频预览" onLoadedMetadata={e=>preparePlayer(e.currentTarget)} onSeeked={e=>{if(video.current!==e.currentTarget)return;initialReady.current=true;setPlayerReady(true);if(movie?.autoplay&&e.currentTarget.paused)startPlayer(e.currentTarget);}} onPlay={()=>setPlaying(true)} onPause={()=>setPlaying(false)} onEnded={()=>setPlaying(false)} onError={()=>setPlayError("整集预览读取失败，请重新打开工程再生成预览。")} />
            : <div className="monitor-empty"><span>▶</span><strong>{plan.totalFrames ? "选择时间位置或生成整集预览" : "尚未采用视频镜头"}</strong><small>不会将静态占位图作为成片。</small></div>}
        </div>
        <div className="transport">
          <span className="timecode"><input aria-label="主时间码（非丢帧）" value={timeDraft??formatTimecode(frame,plan.frameRate)} onChange={e=>setTimeDraft(e.target.value)} onBlur={()=>setTimeDraft(undefined)} onKeyDown={e=>{if(e.key==="Enter"){const next=parseTimecode(e.currentTarget.value,plan.frameRate,plan.totalFrames);if(next!==null){locate(next);setTimeDraft(undefined);}else e.currentTarget.setCustomValidity("无效时间码");}else e.currentTarget.setCustomValidity("");}}/><small> / {duration.toFixed(3)} s</small></span>
          <div className="row"><button aria-label="前一帧" disabled={!plan.totalFrames || !!props.rendering || frame === 0} onClick={() => locate(frame - 1)}>◀|</button>
            <button aria-label="定位预览帧" disabled={!plan.totalFrames || !!props.rendering} onClick={() => locate(frame)}>定位帧</button>
            <button aria-label="后一帧" disabled={!plan.totalFrames || !!props.rendering || frame >= plan.totalFrames - 1} onClick={() => locate(frame + 1)}>|▶</button></div>
          {mode==="video"&&<button disabled={!plan.totalFrames||!!props.rendering||overlayStale||!!movie&&!playerReady} onClick={()=>{if(!video.current){void props.render("preview",true);return;}if(video.current.paused){if(video.current.ended)video.current.currentTime=0;startPlayer(video.current);}else video.current.pause();}}>{playing?"暂停":"播放"}</button>}<span data-testid="current-frame" data-frame={frame} data-source-tick={mapping?.sourceTick}>{plan.totalFrames ? frame + 1 : 0} / {plan.totalFrames} 帧</span>
        </div>
        {playError&&<p role="alert">{playError}</p>}
        {mapping&&mapping.contributors.length>1&&<div className="transition-samples" data-testid="transition-samples">{mapping.contributors.map((item,index)=><span key={item.span.clipId} data-source-tick={item.sourceTick} data-weight-num={item.weightNumerator} data-weight-den={item.weightDenominator}>{index===0?"A":"B（预滚画面）"} · {ticksToSeconds(item.sourceTick).toFixed(3)}s · {(100*item.weightNumerator/item.weightDenominator).toFixed(1)}%</span>)}</div>}
      </section>
      <aside className="panel inspector"><h2>{mode==="stage"?"3D 场次卡点":"镜头调整"}</h2>
        {mode==="stage"?<StageInspector snapshot={snapshot} plan={plan} frame={frame} edit={props.edit} busy={props.busy}/>:selected ? <>
          <strong>{props.shotName(selected.id)}</strong><small className="source-name">{sourceLabel}</small>
          <p className="hint">仅修改源区间；原视频不被覆盖。以下以成片帧为单位。</p>
          <label className="field">源起点（帧）<input aria-label="源起点帧" type="number" min="0" step="1" value={start} onChange={e => setDraft("start", e.target.value)} /></label>
          <label className="field">源终点（不含）<input aria-label="源终点帧" type="number" min="1" step="1" value={end} onChange={e => setDraft("end", e.target.value)} /></label>
          <button className="primary" disabled={props.busy || !validTrim} onClick={() => props.edit({
            type: "trim", clipId: selected.id, sourceInTick: Number(start) * frameTick, sourceOutTick: Number(end) * frameTick,
          }, "应用裁切")}>应用裁切</button>
          <div className="row"><button disabled={props.busy||!orderAt(selectedIndex-1)} onClick={()=>moveTo(selectedIndex-1)}>← 前移</button>
            <button disabled={props.busy||!orderAt(selectedIndex+1)} onClick={()=>moveTo(selectedIndex+1)}>后移 →</button></div>
          {clips.length>1&&<div className="row wrap"><label className="row">移到第<input aria-label="片段目标序位" type="number" style={{width:68}} min="1" max={clips.length} step="1" value={targetValue} disabled={props.busy} onChange={e=>setMoveDraft({id:selected.id,revision:snapshot.revision,value:e.target.value})}/>位</label>
            <button disabled={props.busy||!orderAt(targetOrdinal)} onClick={()=>moveTo(targetOrdinal)}>移动到序位</button></div>}
          {selectedSpan&&<RetimePanel clip={selected} span={selectedSpan} rate={plan.frameRate} busy={props.busy||!!props.rendering} blockedByTransition={adjacentTransition(selected.id)} edit={props.edit}/>}
          <DissolvePanel right={selected} left={plan.videoSpans[selectedIndex-1]} frameTick={frameTick} busy={props.busy||!!props.rendering} edit={props.edit}/>
          <details><summary>专业切点操作</summary>
            {adjacentTransition(selected.id)&&<p className="hint">此镜头参与已绑定的叠化；请先移除相关叠化，再拆分或滚切。</p>}
            <button disabled={props.busy||adjacentTransition(selected.id)||isRetimed(selected.retime)||!selectedSpan||frame*frameTick<=selectedSpan.timelineStartTick||frame*frameTick>=selectedSpan.timelineEndTick} onClick={()=>props.edit({type:"split",clipId:selected.id,atFrame:frame},"拆分镜头")}>在播放头拆分</button>
            {clips[selectedIndex+1]&&<><label className="field">与下一镜滚动切点（帧）<input type="number" aria-label="滚动切点帧数" value={rollDelta} onChange={e=>setRollDelta(e.target.value)}/></label><button disabled={props.busy||adjacentTransition(selected.id)||adjacentTransition(clips[selectedIndex+1]!.id)||isRetimed(selected.retime)||isRetimed(clips[selectedIndex+1]?.retime)||!Number.isSafeInteger(Number(rollDelta))||!Number(rollDelta)} onClick={()=>props.edit({type:"roll",leftClipId:selected.id,rightClipId:clips[selectedIndex+1]!.id,deltaFrames:Number(rollDelta)},"滚动切点")}>应用滚动切点</button></>}
          </details>
          <p className="hint">重排仅改变成片顺序，原场次、参考与素材不变。源定位字幕及其已应用配音跟随镜头，普通独立音轨保持原时刻；已有叠化不自动拆除。请复核新接缝。裁切或重排均可单步撤销。</p>
        </> : <p className="hint">先在分镜页为镜头采用本地视频。</p>}
      </aside>
    </div>
    <section className="panel timeline"><div className="row between"><h2>时间线</h2><small>{plan.frameRate.num}/{plan.frameRate.den} FPS · {plan.width} × {plan.height}</small></div>
      <div className="timeline-scale" aria-hidden="true">{markers.map((marker, i) => <span key={i}>{marker.toFixed(2)}s</span>)}</div>
      <input aria-label="主时间线播放头" className="playhead-range" type="range" min="0" max={Math.max(0, plan.totalFrames - 1)}
        value={frame} disabled={!plan.totalFrames || !!props.rendering} onChange={event => {video.current?.pause();props.scrub(Number(event.target.value));}}
        onPointerUp={event => locate(Number(event.currentTarget.value))}
        onKeyUp={event => locate(Number(event.currentTarget.value))} />
      <div className="track-row"><span className="track-title">V1/A1</span><div className="track" data-testid="timeline-clips">
        {clips.map(clip => {const span=plan.videoSpans.find(item=>item.clipId===clip.id)!;return <button className={clip.id === selected?.id ? "clip selected" : "clip"} key={clip.id}
          aria-label={`时间线 ${props.shotName(clip.id)}`} data-start-frame={span.outputStartFrame} data-output-frames={span.outputFrames}
          draggable={canDrag} data-drop-edge={dropMark?.clipId===clip.id?dropMark.edge:undefined}
          onDragStart={event=>beginDrag(event,clip.id)} onDragOver={event=>dragOver(event,clip.id)}
          onDragLeave={event=>{if(!event.currentTarget.contains(event.relatedTarget as Node|null))setDropMark(old=>old?.clipId===clip.id?undefined:old);}}
          onDrop={event=>dropClip(event,clip.id)} onDragEnd={clearDrag} style={{
            flexBasis: (span.timelineEndTick-span.timelineStartTick) / plan.totalTicks * 100 + "%",
          }} onClick={() => { if(dragged.current)return;props.setSelectedClip(clip.id); if (!props.rendering) locate(span.outputStartFrame); }}>
          <strong>{props.shotName(clip.id)}</strong><small>{ticksToSeconds(span.timelineEndTick-span.timelineStartTick).toFixed(3)}s · {clip.retime?.kind==="hold"?"定格":clip.retime?.kind==="speed"?`${clip.retime.num/clip.retime.den}×`:clip.audio?.participation??"原生混音"}</small>
        </button>})}
        {!!clips.length && <i className="playhead" style={{ left: cursorPct + "%" }} />}
        {!clips.length && <p className="hint">镜头采用后自动生成主轨。</p>}
      </div></div>
      {clips.length>1&&<small className="hint">拖动主轨镜头到另一镜头的左半或右半，沿高亮边缘插入；原场次、素材和已锁采用版本不变。</small>}
      {overlayRecord&&<div className="track-row"><span className="track-title">V2{overlayStale?" !":""}</span><div className="track" data-testid="overlay-track">{overlayRecord.document.clips.filter(clip=>clip.timelineStartTick<plan.totalTicks).map(clip=><button key={clip.id} className={`clip overlay-clip ${selectedOverlay===clip.id?"selected":""}`} data-start-frame={clip.timelineStartTick/frameTick} data-end-frame={clip.timelineEndTick/frameTick} style={{position:"absolute",left:clip.timelineStartTick/plan.totalTicks*100+"%",width:Math.max(0,Math.min(clip.timelineEndTick,plan.totalTicks)-clip.timelineStartTick)/plan.totalTicks*100+"%"}} onClick={()=>{setSelectedOverlay(clip.id);if(!overlayStale&&!props.rendering)locate(clip.timelineStartTick/frameTick);}}><strong>{snapshot.assets.find(asset=>asset.id===clip.assetId)?.name}</strong></button>)}<i className="playhead" style={{left:cursorPct+"%"}}/></div></div>}
      {snapshot.timeline.tracks.filter(track=>track.kind==="audio").map(track=><div className="track-row" key={track.id}><span className="track-title">A · {track.clips[0]?.audioRole??"audio"}{track.muted&&<small>静音</small>}</span><div className="track" data-testid="audio-track">
        {track.clips.map(clip=><button key={clip.id} className="clip audio-clip" style={{position:"absolute",left:clip.timelineStartTick/plan.totalTicks*100+"%",width:(clip.sourceOutTick-clip.sourceInTick)/plan.totalTicks*100+"%"}} onClick={()=>locate(Math.floor(clip.timelineStartTick/frameTick))}><strong>{snapshot.assets.find(asset=>asset.id===clip.assetId)?.name}</strong>{(track.muted||clip.muted)&&<small>静音</small>}</button>)}
        <i className="playhead" style={{left:cursorPct+"%"}}/>
      </div></div>)}
    </section>
    <OverlayPanel snapshot={snapshot} plan={plan} frame={frame} frameTick={frameTick} selectedId={selectedOverlay} select={setSelectedOverlay} edit={props.edit} busy={props.busy||!!props.rendering} importMedia={props.importOverlay}/>
    {mode==="stage"&&<StageGuidePanel snapshot={snapshot} plan={plan} frame={frame} busy={props.busy||!!props.rendering}/>}
    {selected?.takeId&&!isRetimed(selected.retime)&&!isRetimed(clips[selectedIndex+1]?.retime)&&!clips[selectedIndex+1]?.transitionIn&&clips[selectedIndex+1]?.takeId&&(selected.shotId??selected.id)!==(clips[selectedIndex+1]!.shotId??clips[selectedIndex+1]!.id)&&<section className="panel"><ObservationPanel snapshot={snapshot} busy={props.busy||!!props.rendering} choices={[{label:"观察当前镜头至下一镜接缝",selection:{purpose:"seam",previousClipId:selected.id,nextClipId:clips[selectedIndex+1]!.id}}]}/></section>}
    <PortableDelivery snapshot={snapshot} plan={plan} busy={props.busy||!!props.rendering}/>
    <ObservationHistory snapshot={snapshot}/>
    <SubtitlePanel snapshot={snapshot} plan={plan} clip={selected} frameTick={frameTick} busy={props.busy} edit={props.edit} exportSrt={props.subtitleExport} programmePlayback={programmePlayback} onAuditionStart={pauseForAudition}/>
    <AudioInspector snapshot={snapshot} clip={selected} frameTick={frameTick} frame={frame} busy={props.busy} edit={props.edit} importAudio={props.importAudio}/>
  </section>;
}
