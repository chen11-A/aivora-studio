import {emptySceneRemovalIssue} from "../core/scene-removal";
import { useRef, useState } from "react";
import { compileTimeline, frameToTick, ticksToSeconds } from "../timeline";
import type { DesktopRequest, DesktopResponse, RevisionEdit, Snapshot, HandoffFormat } from "../app/contracts";
import {ReferenceQCPanel} from "./ReferenceQCPanel";
import {VfrPanel} from "./VfrPanel";
import {StoryReview} from "./StoryReview";
import {ProviderSettings} from "./ProviderSettings";
import {TakePanel,BatchPanel} from "./TakePanel";
import {ShotGroupPanel} from "./ShotGroupPanel";
import { Editor, type ReorderFocus } from "./Editor";
import { OutlinePanel } from "./OutlinePanel";
import { FilmAssets } from "./FilmAssets";
import { DirectorPanel, type AnimaticPreview } from "./DirectorPanel";
import type {AnimaticVoiceSelection} from "../animatic";
import { acceptsFrame, acceptsRender } from "./render-identity";

const stages = ["剧本", "角色场景", "分镜", "剪辑"] as const;
type Project = { directory: string; snapshot: Snapshot };
type PendingReorderFocus=ReorderFocus&{ticket:number};
type Preview = { url: string; revision: number; frame?: number; startFrame?: number; autoplay?: boolean; session?: number; subtitleNotes?:string[]; };
const subtitleNote=(notes?:readonly string[])=>notes?.length?" · "+notes.join("；"):"";
const describeError = (error: unknown): string => error instanceof Error ? error.message : String(error);

export function App() {
  const [project, setProject] = useState<Project>();
  const latest = useRef<Project | undefined>(undefined);
  const [settings,setSettings]=useState(false);
  const [episodeTitle,setEpisodeTitle]=useState("");
  const [normalizeAudio,setNormalizeAudio]=useState(false);
  const [stage, setStage] = useState(0);
  const [size,setSize] = useState<"1080"|"360">("1080");
  const [handoff,setHandoff] = useState<Extract<DesktopResponse,{kind:"handoff"}>>();
  const [quality,setQuality] = useState<Extract<DesktopResponse,{kind:"export"}>>();
  const [title, setTitleState] = useState("新短片");
  const titleDraft = useRef("新短片");
  const setTitle = (value: string) => { titleDraft.current = value; setTitleState(value); };
  const [script, setScriptState] = useState("");
  const scriptDraft = useRef("");
  const setScript = (value: string) => { scriptDraft.current = value; setScriptState(value); };
  const [sceneTitle, setSceneTitle] = useState("");
  const [shotTitle, setShotTitle] = useState("");
  const [selectedScene, setSelectedScene] = useState("");
  const [selectedClip, setSelectedClip] = useState("");
  const [activity, setActivity] = useState("");
  const actionLock = useRef(false);
  const [rendering, setRendering] = useState("");
  const renderLock = useRef(false);
  const [status, setStatus] = useState("新建或打开 v4 工程，开始本地制作。");
  const [failed, setFailed] = useState(false);
  const [preview, setPreview] = useState<Preview>();
  const movieCache = useRef<(Preview & { normalized: boolean }) | undefined>(undefined);
  const [animatic, setAnimatic] = useState<AnimaticPreview>();
  const [frame, setFrame] = useState(0);
  const frameRequest = useRef(0);

  const snapshot = project?.snapshot;
  const timeline = snapshot?.timeline;
  const plan = timeline ? compileTimeline(timeline) : undefined;
  const adoptedProposal = snapshot?.film.proposals.find(item => item.id === snapshot.film.adoptedProposalId && item.scriptRevision === snapshot.film.scriptRevision && item.outlineId === snapshot.film.outline?.id);
  const activeEpisodeId=snapshot?.production.activeEpisodeId;
  const episodeScenes=snapshot?.scenes.filter(scene=>scene.episodeId===activeEpisodeId)??[];
  const effectiveSceneId=episodeScenes.some(scene=>scene.id===selectedScene)?selectedScene:episodeScenes[0]?.id??"";
  const visibleScenes = (adoptedProposal ? snapshot?.film.outline?.scenes ?? [] : episodeScenes).filter(scene=>scene.episodeId===activeEpisodeId);
  const visibleShots = (adoptedProposal ? adoptedProposal.shots : snapshot?.shots ?? []).filter(shot=>visibleScenes.some(scene=>scene.id===shot.sceneId));
  const videoClips = timeline?.tracks.find((item) => item.kind === "video")?.clips ?? [];
  const shotName = (id: string) => snapshot?.shots.find((shot) => shot.id === (videoClips.find(clip=>clip.id===id)?.shotId??id))?.title ?? id;

  function applyProject(response: Extract<DesktopResponse, { kind: "project" }>, submitted?: DesktopRequest, focus?:PendingReorderFocus) {
    const next = { directory: response.directory, snapshot: response.snapshot };
    const previous = latest.current;
    if (previous?.directory === next.directory && previous.snapshot.revision > next.snapshot.revision) return;
    latest.current = next;
    setProject(next);
    const switched = !previous || previous.directory !== next.directory;
    // Preserve the user's continued typing while an earlier save or Undo ack travels
    // through IPC. Only replace a clean draft or the exact draft that was submitted.
    const submittedTitle = submitted?.kind === "edit" && submitted.edit.type === "renameProject"
      ? submitted.edit.title : undefined;
    const submittedScript = submitted?.kind === "edit" && submitted.edit.type === "editScript"
      ? submitted.edit.scriptText : undefined;
    if (switched || titleDraft.current === previous?.snapshot.project.title ||
        submittedTitle === titleDraft.current.trim()) setTitle(next.snapshot.project.title);
    if (switched || scriptDraft.current === previous?.snapshot.project.scriptText ||
        submittedScript === scriptDraft.current || submitted?.kind === "importScript") setScript(next.snapshot.project.scriptText);
    const episodeSwitched=previous?.snapshot.production.activeEpisodeId!==next.snapshot.production.activeEpisodeId;
    if(episodeSwitched){setSelectedScene(next.snapshot.scenes.find(scene=>scene.episodeId===next.snapshot.production.activeEpisodeId)?.id??"");setSelectedClip("");setFrame(0);}
    if (switched) {
      setSelectedScene(next.snapshot.scenes.find(scene=>scene.episodeId===next.snapshot.production.activeEpisodeId)?.id??"");
      setSelectedClip("");
      setFrame(0);
      setStage(0);
    }
    if (!previous || previous.directory !== next.directory || previous.snapshot.revision !== next.snapshot.revision) {
      const nextPlan = compileTimeline(next.snapshot.timeline);
      // Only an explicit successful UI reorder may follow the moved placement.
      // A more recent user seek/scrub owns the playhead, even if IPC was delayed.
      const moved=focus&&submitted?.kind==="edit"&&submitted.edit.type==="reorder"&&!switched&&!episodeSwitched&&
        previous?.snapshot.revision===submitted.revision&&focus.ticket===frameRequest.current
        ?nextPlan.videoSpans.find(span=>span.clipId===focus.clipId):undefined;
      frameRequest.current += 1;
      movieCache.current = undefined;
      setPreview(undefined);
      setAnimatic(undefined);
      if(moved&&focus){
        const nextFrame=moved.outputStartFrame+Math.min(focus.offsetFrame,moved.outputFrames-1);
        setSelectedClip(moved.clipId);setFrame(nextFrame);
        return focus.refreshPreview?nextFrame:undefined;
      }
      setFrame((frame) => Math.max(0, Math.min(frame, nextPlan.totalFrames - 1)));
    }
  }

  async function act(message: DesktopRequest, description: string, focus?:PendingReorderFocus) {
    if (actionLock.current) return;
    actionLock.current = true;
    setActivity(description);
    setFailed(false);
    try {
      const response = await window.aivoraV4.request(message);
      if (response.kind === "project") {
        const movedFrame=applyProject(response,message,focus);
        setStatus(`${description}完成 · 修订 ${response.snapshot.revision}${response.lastProjectWarning?" · "+response.lastProjectWarning:""}`);
        if(movedFrame!==undefined)void seek(movedFrame,true);
      } else if (response.kind === "closed") {
        latest.current = undefined;
        ++frameRequest.current;
        movieCache.current = undefined;
        setProject(undefined);
        setPreview(undefined);
        setAnimatic(undefined);
        setStage(0);
        setStatus("工程已关闭，已提交的编辑已保存。");
      } else if(response.kind==="subtitleExport"){setStatus(`SRT 已导出 · ${response.cueCount} 条 · ${response.path}`);
      } else if (response.kind === "cancelled") {
        setStatus("已取消，未执行操作。");
      }
    } catch (error) {
      setFailed(true);
      setStatus(describeError(error));
      // A multi-file import can save earlier files before a later file fails.
      // Refresh committed state, without discarding the error or unsaved script.
      try {
        const refreshed = await window.aivoraV4.request({ kind: "snapshot" });
        if (refreshed.kind === "project") applyProject(refreshed);
      } catch { /* explicit reopen remains available */ }
    } finally {
      actionLock.current = false;
      setActivity("");
    }
  }

  function edit(command: RevisionEdit, description: string, focus?:ReorderFocus) {
    if (!latest.current) return;
    void act({ kind: "edit", projectId: latest.current.snapshot.project.id, revision: latest.current.snapshot.revision,
      operationId: crypto.randomUUID(), edit: command }, description,
      command.type==="reorder"&&focus?{...focus,ticket:frameRequest.current}:undefined);
  }

  function openOrClose(kind: "open" | "close" | "reopen", description: string) {
    if (snapshot && (script !== snapshot.project.scriptText || title.trim() !== snapshot.project.title) &&
        !window.confirm("剧本或剧名尚未保存，继续会丢弃未提交的内容。确定继续？")) return;
    void act({ kind }, description);
  }

  async function seek(nextFrame: number, retainEditStatus=false) {
    const at = latest.current;
    if (!at || !plan?.totalFrames) return;
    const clamped = Math.max(0, Math.min(nextFrame, plan.totalFrames - 1));
    const ticket = ++frameRequest.current;
    setFrame(clamped);
    setPreview(undefined);
    setFailed(false);
    try {
      const result = await window.aivoraV4.request({ kind: "frame", projectId: at.snapshot.project.id, revision: at.snapshot.revision, frame: clamped });
      if (result.kind !== "frame" || !acceptsFrame(latest.current?.snapshot, result, ticket, frameRequest.current)) return;
      setPreview({ url: result.url, revision: result.revision, frame: result.frame });
      const notes=subtitleNote(result.subtitleNotes);
      if(retainEditStatus){if(notes)setStatus(current=>current+notes);}
      else setStatus(`实际解码帧 ${result.frame + 1} · 修订 ${result.revision}${notes}`);
    } catch (error) {
      if (ticket !== frameRequest.current) return;
      setFailed(true);
      setStatus(retainEditStatus?`镜头顺序已保存，但实际帧预览未完成：${describeError(error)}`:describeError(error));
    }
  }

  async function render(kind: "preview" | "export" | "handoff", autoplay = false, format:HandoffFormat="otio") {
    const at = latest.current;
    if (!at || !plan?.totalFrames || renderLock.current) return;
    const ticket = ++frameRequest.current;
    const startFrame = frame;
    if (kind === "preview" && movieCache.current?.revision === at.snapshot.revision && movieCache.current.normalized === normalizeAudio) {
      setPreview({ ...movieCache.current, startFrame, autoplay, session: ticket });
      setStatus(`整集预览完成 · 修订 ${at.snapshot.revision}（复用当前预览）${subtitleNote(movieCache.current.subtitleNotes)}`);
      return;
    }
    if (kind === "preview") movieCache.current = undefined; // backend replaces the previous reusable movie
    renderLock.current = true;
    setRendering(kind === "preview" ? "生成整集预览" : kind==="handoff"?format==="kdenlive"?"核验并导出 Kdenlive 兼容素材包":"导出可编辑素材包":"导出 MP4");
    setFailed(false);
    try {
      const scope={projectId:at.snapshot.project.id,revision:at.snapshot.revision};
      const result = await window.aivoraV4.request(kind==="handoff"?{kind,...scope,format}:{kind,...scope,normalizeAudio});
      if (result.kind === "preview") {
        if (acceptsRender(latest.current?.snapshot, result)) {
          if (ticket === frameRequest.current) {
            movieCache.current = { url: result.url, revision: result.revision, normalized: normalizeAudio,subtitleNotes:result.subtitleNotes };
            setPreview({ ...movieCache.current, startFrame, autoplay, session: ticket });
            setStatus(`整集预览完成 · 修订 ${result.revision} · ${ticksToSeconds(result.durationTick).toFixed(3)} 秒${subtitleNote(result.subtitleNotes)}`);
          }
        } else {
          setStatus(`修订 ${result.revision} 的预览已过期，未覆盖当前画面。`);
        }
      } else if(result.kind==="handoff"){
        const isCurrent=acceptsRender(latest.current?.snapshot,result);
        setHandoff(result);setStatus(`${result.format==="kdenlive"?"Kdenlive 兼容素材包已导出":"可编辑素材包已导出"} · 修订 ${result.revision}${isCurrent?"":"（先前版本）"} · ${result.format==="otio"?"接收客户端未验证":"需在接收端核对"}：${result.result.directory}`);
      } else if (result.kind === "export") {
        const isCurrent = acceptsRender(latest.current?.snapshot, result);
        setQuality(result);
        setStatus(`MP4 已导出 · 修订 ${result.revision}${isCurrent ? "" : "（先前版本）"} · ${ticksToSeconds(result.durationTick).toFixed(3)} 秒：${result.path}${subtitleNote(result.subtitleNotes)}`);
      } else if (result.kind === "cancelled") {
        setStatus("导出已取消。");
      }
    } catch (error) {
      setFailed(true);
      setStatus(describeError(error));
    } finally { renderLock.current = false; setRendering(""); }
  }

  async function makeAnimatic(guideVoices:AnimaticVoiceSelection[]=[]) {
    const at = latest.current;
    if (!at || renderLock.current) return;
    renderLock.current = true;
    setRendering("生成故事卷预演");
    setFailed(false);
    setAnimatic(undefined);
    try {
      const result = await window.aivoraV4.request({ kind: "animatic", projectId: at.snapshot.project.id, revision: at.snapshot.revision,...(guideVoices.length?{guideVoices}:{}) });
      if (result.kind === "animatic" && acceptsRender(latest.current?.snapshot, result)) {
        setAnimatic(result);
        setStatus(`故事卷预演完成 · 修订 ${result.revision} · ${result.receipt.audio==="temporary-guide-voice"?"本地临时对白，非成片":"静音计划，非成片"}`);
      } else if (result.kind === "animatic") setStatus("旧修订的预演已过期，未显示到当前稿。");
    } catch (error) { setFailed(true); setStatus(describeError(error)); }
    finally { renderLock.current = false; setRendering(""); }
  }

  const shotCount = visibleShots.length;
  const videoAssets = snapshot?.assets.filter(asset => asset.kind === "video") ?? [];
  const assetCount = videoAssets.length;
  const totalTime = plan ? ticksToSeconds(plan.totalTicks).toFixed(3) + " s" : "—";

  return (
    <div className="workspace">
      <header className="topbar">
        <div className="brand"><span className="brand-mark">A</span><div><strong>AIVORA <span>STUDIO</span></strong><small>本地制作台 · v4 Phase 3A</small></div></div>
        <nav aria-label="制作阶段" className="stages">
          {stages.map((name, index) => <button key={name} aria-current={stage === index ? "step" : undefined}
            className={stage === index ? "stage active" : "stage"} disabled={!snapshot && index !== 0}
            onClick={() => setStage(index)}><span className="stage-number">0{index + 1}</span>{name}</button>)}
        </nav>
        <div className="edition"><button onClick={()=>setSettings(true)}>模型设置</button></div>
      </header>
      <section className="projectbar" aria-label="工程管理">
        <div className="project-info"><strong>{snapshot?.project.title ?? "尚未打开工程"}</strong>
          {project && <small title={project.directory}>{project.directory}</small>}
        </div>
        <div className="row">
          <button disabled={!!activity} onClick={() => openOrClose("open", "打开工程")}>打开工程</button>
          <button disabled={!snapshot || !!activity || !!rendering} onClick={() => openOrClose("close", "关闭工程")}>关闭工程</button>
          <button disabled={!!activity || !!rendering} onClick={() => openOrClose("reopen", "恢复工程")}>重新打开</button>
          <span className="separator" />
          <button disabled={!snapshot?.canUndo || !!activity} onClick={() => edit({ type: "undo" }, "撤销")} aria-label="撤销">↶ 撤销</button>
          <button disabled={!snapshot?.canRedo || !!activity} onClick={() => edit({ type: "redo" }, "重做")} aria-label="重做">↷ 重做</button>
        </div>
      </section>
      {settings&&<ProviderSettings close={()=>setSettings(false)} canConfigureMedia={!snapshot&&!activity&&!rendering}/>}
      <main>
        {snapshot&&<div className="episode-strip row wrap"><label className="row">当前分集<select aria-label="当前分集" value={activeEpisodeId??""} disabled={!!activity||!!rendering} onChange={e=>edit({type:"selectEpisode",episodeId:e.target.value},"切换分集")}>{snapshot.episodes.map(item=><option key={item.id} value={item.id}>{item.title}</option>)}</select></label><input aria-label="新分集名称" placeholder="新分集名称" value={episodeTitle} onChange={e=>setEpisodeTitle(e.target.value)}/><button disabled={!!activity||!episodeTitle.trim()} onClick={()=>{edit({type:"addEpisode",title:episodeTitle},"添加分集");setEpisodeTitle("");}}>添加分集</button><small>单集与连载使用同一制作质量及工作流；切换保留其它分集剪辑。</small></div>}
        {!snapshot ? <div className="welcome">
          <p className="eyebrow">START A PROJECT</p><h1>从剧本到成片</h1>
          <p className="lead">创建全新的 v4 工程，导入本地视频，组织场次、裁切镜头并导出实际 MP4。无需外部模型或付费调用。</p>
          <label className="field">剧名<input aria-label="新工程剧名" value={title} onChange={event => setTitle(event.target.value)} /></label>
          <label className="field">输出画幅<select aria-label="输出画幅" value={size} onChange={e=>setSize(e.target.value as "1080"|"360")}><option value="1080">1920 × 1080</option><option value="360">640 × 360（轻量试剪）</option></select></label>
          <div className="row">
            <button className="primary" disabled={!!activity || !title.trim()} onClick={() => void act({ kind: "new", title, fixture: false, size }, "创建工程")}>创建空工程</button>
            <button disabled={!!activity || !title.trim()} onClick={() => void act({ kind: "new", title, fixture: true, size }, "创建示范工程")}>创建两场四镜示范</button>
          </div>
          <p className="hint">示范仅预置场次和镜头结构，视频需从本地导入；不会用占位画面冒充成片。</p>
        </div> : stage === 0 ? <section className="stage-content">
          <div className="stage-head"><div><p className="eyebrow">01 / SCRIPT</p><h1>剧本</h1><p>把故事写在工程里；保存后可撤销、重开恢复。</p></div>
            <button className="primary" onClick={() => setStage(1)}>角色场景 →</button></div>
          <div className="panel script-panel">
            <label className="field">剧名<div className="row"><input aria-label="剧名" value={title} onChange={e => setTitle(e.target.value)} />
              <button disabled={!!activity || !title.trim() || title.trim() === snapshot.project.title} onClick={() => edit({ type: "renameProject", title: title.trim() }, "保存剧名")}>保存剧名</button></div></label>
            <label className="field fill">剧本原文<textarea aria-label="剧本原文" placeholder="在此输入或粘贴剧本…" value={script} onChange={event => setScript(event.target.value)} /></label>
            <div className="row between wrap"><button disabled={!!activity} onClick={() => { if (script === snapshot.project.scriptText || window.confirm("未保存的剧本将由导入文本替换，继续？")) void act({ kind: "importScript", projectId: snapshot.project.id, revision: snapshot.revision }, "导入剧本"); }}>导入 TXT / MD</button><small>{script.length} 字 · {script === snapshot.project.scriptText ? "已保存" : "未应用"}</small>
              <button className="primary" disabled={!!activity || script === snapshot.project.scriptText} onClick={() => edit({ type: "editScript", scriptText: script }, "保存剧本")}>保存剧本</button></div>
          </div>
          <StoryReview snapshot={snapshot} busy={!!activity||script!==snapshot.project.scriptText} onProject={response=>{if(latest.current?.snapshot.project.id===response.snapshot.project.id)applyProject(response);}}/>
          {!!snapshot.project.scriptText.trim() && <OutlinePanel key={snapshot.project.id + ":" + snapshot.film.scriptRevision + ":" + (snapshot.film.outline?.id ?? "")} snapshot={snapshot} busy={!!activity || script !== snapshot.project.scriptText} edit={edit} />}
        </section> : stage === 1 ? <section className="stage-content">
          <div className="stage-head"><div><p className="eyebrow">02 / ASSETS</p><h1>角色场景</h1><p>采用角色、场景及道具参考，再导入真实视频。原始素材保持不变。</p></div>
            <button className="primary" onClick={() => setStage(2)}>分镜 →</button></div>
          <VfrPanel snapshot={snapshot} busy={!!activity} normalize={(ticket,acceptedMaxGapTick)=>void act({kind:"normalizeVfr",projectId:snapshot.project.id,revision:snapshot.revision,ticket,acceptedMaxGapTick},"生成 CFR 工作副本")}/>
          <ReferenceQCPanel snapshot={snapshot} busy={!!activity||!!rendering}/>
          <FilmAssets snapshot={snapshot} busy={!!activity} edit={edit} importImages={() => void act({ kind: "import", projectId: snapshot.project.id, revision: snapshot.revision, mediaKind: "reference" }, "导入参考图片")} />
          <div className="columns">
            <section className="panel"><h2>场次 <span>{episodeScenes.length}</span></h2>
              {episodeScenes.map((scene, index) => {
                const issue=emptySceneRemovalIssue(snapshot,scene.id),count=snapshot.shots.filter(shot=>shot.sceneId===scene.id).length;
                return <div className="list-item" key={scene.id}><span className="index">{String(index+1).padStart(2,"0")}</span><div><strong>{scene.title}</strong><small>{count} 个镜头</small>{issue&&count===0&&<small>{issue}</small>}</div>
                  {!issue&&<button aria-label={"删除空场次 "+scene.title} disabled={!!activity||!!rendering} onClick={()=>{if(window.confirm("删除空场次「"+scene.title+"」？不会删除任何镜头或素材，可撤销。"))edit({type:"removeEmptyScene",sceneId:scene.id},"删除空场次");}}>删除空场</button>}</div>;
              })}
              {episodeScenes.length === 0 && <p className="hint">当前分集尚无场次，请添加场次。</p>}
              <div className="row add-row"><input aria-label="新场次名称" placeholder="新场次名称" value={sceneTitle} onChange={e => setSceneTitle(e.target.value)} />
                <button disabled={!!activity || !sceneTitle.trim()} onClick={() => { edit({ type: "addScene", title: sceneTitle }, "添加场次"); setSceneTitle(""); }}>添加场次</button></div>
            </section>
            <section className="panel"><div className="row between"><h2>本地视频 <span>{assetCount}</span></h2>
              <button className="primary" disabled={!!activity} onClick={() => void act({ kind: "import", projectId: snapshot.project.id, revision: snapshot.revision }, "导入视频")}>导入视频</button></div>
              {videoAssets.map(asset => <div className="list-item" key={asset.id}><span className="asset-icon">▶</span><div><strong title={asset.name}>{asset.name}</strong><small>{asset.durationTick !== undefined ? ticksToSeconds(asset.durationTick).toFixed(3) + " 秒" : "未探测时长"} · {(asset.byteLength / 1024 / 1024).toFixed(2)} MB</small></div></div>)}
              {!assetCount && <p className="hint">请选择电脑上的视频文件。</p>}
              <p className="hint">本地视频须由用户明确采用；参考图片不会被当作动态视频。</p>
            </section>
          </div>
        </section> : stage === 2 ? <section className="stage-content">
          <div className="stage-head"><div><p className="eyebrow">03 / SHOTS</p><h1>分镜</h1><p>为每个镜头选择一个已导入的视频，形成连续主画面轨。</p></div>
            <button className="primary" onClick={() => setStage(3)}>剪辑 →</button></div>
          <DirectorPanel snapshot={snapshot} busy={!!activity} onProject={response=>{if(latest.current?.snapshot.project.id===response.snapshot.project.id&&latest.current.snapshot.revision<=response.snapshot.revision)applyProject(response);}} edit={edit} preview={animatic?.revision === snapshot.revision ? animatic : undefined} rendering={rendering} renderAnimatic={voices => void makeAnimatic(voices)} importGuideAudio={()=>void act({kind:"import",projectId:snapshot.project.id,revision:snapshot.revision,mediaKind:"audio"},"导入临时对白音频")} cancel={() => void window.aivoraV4.request({kind:"cancelRender"})} onEditing={() => setStage(3)} />
          {adoptedProposal && videoClips.some(clip => !visibleShots.some(shot => shot.id === clip.id)) && <p className="hint" role="alert">剪辑仍保留以前采用的视频，当前导演计划不会自动删除或替换已有素材。请在剪辑页核对实际成片。</p>}
          <ShotGroupPanel key={`${snapshot.project.id}:${snapshot.revision}`} snapshot={snapshot} busy={!!activity} edit={edit}/>
          <BatchPanel snapshot={snapshot} shotIds={visibleShots.map(shot=>shot.id)} busy={!!activity}/>
          <div className="shot-groups">
            {visibleScenes.map(scene => <section className="panel" key={scene.id}>
              <h2>{scene.title} <span>{visibleShots.filter(s => s.sceneId === scene.id).length} 镜</span></h2>
              <div className="shot-grid">
                {visibleShots.filter(shot => shot.sceneId === scene.id).map(shot => {
                  const clip = videoClips.find(clip => clip.id === shot.id);
                  const asset = snapshot.assets.find(asset => asset.id === clip?.assetId);
                  const groupedTake=snapshot.production.takes.find(take=>take.id===clip?.takeId&&take.group);
                  return <article className="shot-card" key={shot.id}>
                    <div className="shot-label"><strong>{shot.title}</strong><span className={clip ? "badge used" : "badge"}>{clip ? "已采用" : "待采用"}</span></div>
                    <div className="shot-thumb"><span>{asset ? "▶" : "未选择视频"}</span>{asset && <small>{asset.name}</small>}</div>
                    <label className="field">采用本地素材<select aria-label={`${shot.title} 采用视频`} disabled={!!activity||snapshot.production.takeSelections.some(item=>item.shotId===shot.id&&item.locked)}
                      value={groupedTake?"":clip?.assetId ?? ""} onChange={e => e.target.value && edit({ type: "assignVideo", shotId: shot.id, assetId: e.target.value }, "采用镜头")}>
                      <option value="" disabled>请选择已导入视频</option>
                      {snapshot.assets.filter(a => a.kind === "video").map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
                    </select></label>
                    {groupedTake&&<small>已采用原片区间 {ticksToSeconds(groupedTake.sourceInTick).toFixed(3)}–{ticksToSeconds(groupedTake.sourceOutTick).toFixed(3)}s（组候选）</small>}
                    <TakePanel snapshot={snapshot} shotId={shot.id} busy={!!activity||!!rendering} edit={edit} onProject={response=>{if(latest.current?.snapshot.project.id===response.snapshot.project.id)applyProject(response);}}/>
                  </article>;
                })}
              </div>
            </section>)}
          </div>
          {!adoptedProposal && <section className="panel row add-row">
            <select aria-label="新增镜头所在场次" value={effectiveSceneId} onChange={e => setSelectedScene(e.target.value)}>
              {!episodeScenes.length && <option value="">请先创建场次</option>}
              {episodeScenes.map(scene => <option key={scene.id} value={scene.id}>{scene.title}</option>)}
            </select>
            <input aria-label="新镜头名称" value={shotTitle} placeholder="新镜头名称" onChange={e => setShotTitle(e.target.value)} />
            <button disabled={!!activity || !shotTitle.trim() || !episodeScenes.length} onClick={() => {
              edit({ type: "addShot", sceneId: effectiveSceneId, title: shotTitle }, "添加镜头"); setShotTitle("");
            }}>添加镜头</button>
          </section>}
        </section> : <Editor snapshot={snapshot} clips={videoClips} plan={plan!}
          shotName={shotName} selectedClip={selectedClip} setSelectedClip={setSelectedClip}
          frame={frame} setFrame={setFrame} scrub={(nextFrame) => { ++frameRequest.current; setPreview(undefined); setFrame(nextFrame); }} seek={seek} preview={preview} rendering={rendering}
          edit={edit} render={render} cancel={() => void window.aivoraV4.request({ kind: "cancelRender" })}
          importOverlay={kind=>void act({kind:"import",projectId:snapshot.project.id,revision:snapshot.revision,mediaKind:kind==="reference"?"reference":undefined},kind==="reference"?"导入叠加图片":"导入叠加视频")} normalizeAudio={normalizeAudio} setNormalizeAudio={setNormalizeAudio} subtitleExport={()=>void act({kind:"subtitleExport",projectId:snapshot.project.id,revision:snapshot.revision},"导出字幕")} busy={!!activity} frameTick={frameToTick(1, snapshot.timeline.frameRate)} quality={quality?.projectId === snapshot.project.id ? quality : undefined} handoff={handoff?.projectId === snapshot.project.id ? handoff : undefined} importAudio={() => void act({kind:"import",projectId:snapshot.project.id,revision:snapshot.revision,mediaKind:"audio"},"导入独立音频")} />}
      </main>
      <footer className="statusbar"><span className={failed ? "status error" : "status"} role="status">{activity || rendering || status}</span>
        <span>{snapshot ? `修订 ${snapshot.revision} · ${shotCount} 镜 · ${videoClips.length} 已采用 · ${totalTime}` : "v4 独立工程格式"}</span>
      </footer>
    </div>
  );
}
