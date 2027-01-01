import { WorkspaceActions, recall, remember, useSettingsFocus } from "./WorkspaceActions";
import { requestWithCloudReview } from "./CloudReviewDialog";
import { CloudOrders } from "./CloudOrders";
import { acceptsProjectRefresh } from "./project-refresh";
import { AlertCircle, ArrowRight, CheckCircle2, Film, FolderOpen, GitBranch, LayoutGrid, Redo2, RotateCcw, Settings, Undo2, XCircle } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { AnimaticVoiceSelection } from "../animatic";
import type { DesktopRequest, DesktopResponse, HandoffFormat, RevisionEdit, Snapshot } from "../app/contracts";
import type { ProjectIntent } from "../core";
import { compileTimeline, frameToTick, ticksToSeconds } from "../timeline";
import { AssetsStageView } from "./AssetsStageView";
import { DirectorPanel, type AnimaticPreview } from "./DirectorPanel";
import { Editor, type ReorderFocus } from "./Editor";
import { ProviderSettings } from "./ProviderSettings";
import { acceptsFrame, acceptsRender } from "./render-identity";
import { ShotCanvasView } from "./ShotCanvasView";
import { RoomCutPanel } from "./RoomCutPanel";
import { ShotGroupPanel } from "./ShotGroupPanel";
import { BatchPanel, TakePanel } from "./TakePanel";
import { ScriptStageView, WelcomeView } from "./WelcomeAndScriptStage";
const stages = ["剧本", "角色场景", "分镜", "剪辑"] as const;
type Project = { directory: string;instanceKey?:string; snapshot: Snapshot };
type PendingReorderFocus = ReorderFocus & { ticket: number };
type Preview = { url: string; revision: number; frame?: number; startFrame?: number; autoplay?: boolean; session?: number; subtitleNotes?: string[] };
const subtitleNote = (notes?: readonly string[]) => (notes?.length ? ` · ${notes.join("；")}` : "");
const describeError = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export function App() {
  const [project, setProject] = useState<Project>();
  const latest = useRef<Project | undefined>(undefined);
  const [settings, setSettings] = useState(false);
  const [episodeTitle, setEpisodeTitle] = useState("");
  const [normalizeAudio, setNormalizeAudio] = useState(false);
  const [stage, setStage] = useState(0);
  const [groupSession, setGroupSession] = useState(0);
  const [shotView, setShotView] = useState<"cards" | "canvas">("cards");
  const [size, setSize] = useState<"1080" | "360">("1080");
  const [aspectRatio, setAspectRatio] = useState<"16:9" | "9:16">("16:9");
  const [visualStyleDraft, setVisualStyleDraft] = useState("");
  const [targetDurDraft, setTargetDurDraft] = useState("");
  const [handoff, setHandoff] = useState<Extract<DesktopResponse, { kind: "handoff" }>>();
  const [quality, setQuality] = useState<Extract<DesktopResponse, { kind: "export" }>>();
  const [title, setTitleState] = useState("新短片");
  const titleDraft = useRef("新短片");
  const setTitle = (value: string) => { titleDraft.current = value; setTitleState(value); };
  const [script, setScriptState] = useState("");
  const scriptDraft = useRef("");
  const setScript = (value: string) => { scriptDraft.current = value; setScriptState(value); };
  const [shotTitle, setShotTitle] = useState("");
  const [selectedScene, setSelectedScene] = useState("");
  const [selectedClip, setSelectedClip] = useState("");
  const [activity, setActivity] = useState("");
  const actionLock = useRef(false);
  const [rendering, setRendering] = useState("");
  const renderLock = useRef(false);
  const [status, setStatus] = useState("新建或打开 v4 工程，开始本地或云端漫剧制作。");
  const [failed, setFailed] = useState(false);
  const [preview, setPreview] = useState<Preview>();
  const movieCache = useRef<(Preview & { normalized: boolean }) | undefined>(undefined);
  const [animatic, setAnimatic] = useState<AnimaticPreview>();
  const [frame, setFrame] = useState(0);
  const frameRequest = useRef(0);
  const pendingFrames = useRef(0), errorEpoch = useRef(0);
  const [decoding, setDecoding] = useState(false);
  function actionFailed(error: unknown) { ++errorEpoch.current; setFailed(true); setStatus(describeError(error)); }
  const [zoom,setZoom]=useState(1);
  useSettingsFocus(settings);
  const snapshot = project?.snapshot;
  const timeline = snapshot?.timeline;
  const plan = timeline ? compileTimeline(timeline) : undefined;
  useEffect(()=>{
    document.documentElement.style.setProperty("--track-width",zoom*100+"%");
    if(project&&plan)remember(project,plan,{selectedScene,selectedClip,shotView,normalizeAudio,stage,zoom,frame});
  },[project,selectedScene,selectedClip,shotView,normalizeAudio,stage,zoom,frame]);
  const adoptedProposal = snapshot?.film.proposals.find(
    (item) => item.id === snapshot.film.adoptedProposalId && item.scriptRevision === snapshot.film.scriptRevision && item.outlineId === snapshot.film.outline?.id,
  );
  const activeEpisodeId = snapshot?.production.activeEpisodeId;
  const episodeScenes = snapshot?.scenes.filter((scene) => scene.episodeId === activeEpisodeId) ?? [];
  const effectiveSceneId = episodeScenes.some((scene) => scene.id === selectedScene) ? selectedScene : episodeScenes[0]?.id ?? "";
  const visibleScenes = (adoptedProposal ? snapshot?.film.outline?.scenes ?? [] : episodeScenes).filter((scene) => scene.episodeId === activeEpisodeId);
  const visibleShots = (adoptedProposal ? adoptedProposal.shots : snapshot?.shots ?? []).filter((shot) => visibleScenes.some((scene) => scene.id === shot.sceneId));
  const videoClips = timeline?.tracks.find((item) => item.kind === "video")?.clips ?? [];
  const shotName = (id: string) => snapshot?.shots.find((shot) => shot.id === (videoClips.find((clip) => clip.id === id)?.shotId ?? id))?.title ?? id;

  function applyProject(response: Extract<DesktopResponse, { kind: "project" }>, submitted?: DesktopRequest, focus?: PendingReorderFocus): number | undefined {
    const previous = latest.current;
    const identity=response.instanceKey??(previous?.directory===response.directory?previous.instanceKey:undefined);
    const next = { directory: response.directory, snapshot: response.snapshot,instanceKey:identity };
    const switched = !previous || previous.directory !== next.directory || previous.instanceKey!==identity || previous.snapshot.project.id!==next.snapshot.project.id;
    if (!switched && previous.snapshot.revision > next.snapshot.revision) return undefined;
    latest.current = next;
    setProject(next);
    const episodeSwitched = previous?.snapshot.production.activeEpisodeId !== next.snapshot.production.activeEpisodeId;
    const submittedTitle = submitted?.kind === "edit" && submitted.edit.type === "renameProject" ? submitted.edit.title : undefined;
    const submittedScript = submitted?.kind === "edit" && submitted.edit.type === "editScript" ? submitted.edit.scriptText : undefined;
    if (switched || titleDraft.current === previous?.snapshot.project.title || submittedTitle === titleDraft.current.trim()) setTitle(next.snapshot.project.title);
    if (switched || scriptDraft.current === previous?.snapshot.project.scriptText || submittedScript === scriptDraft.current || submitted?.kind === "importScript") setScript(next.snapshot.project.scriptText);
    if (switched || previous?.snapshot.project.intent?.visualStyle !== next.snapshot.project.intent?.visualStyle) setVisualStyleDraft(next.snapshot.project.intent?.visualStyle ?? "");
    if (switched || previous?.snapshot.project.intent?.targetDurationSec !== next.snapshot.project.intent?.targetDurationSec) {
      setTargetDurDraft(next.snapshot.project.intent?.targetDurationSec ? String(next.snapshot.project.intent.targetDurationSec) : "");
    }
    if (switched || episodeSwitched) {
      setSelectedScene(next.snapshot.scenes.find((scene) => scene.episodeId === next.snapshot.production.activeEpisodeId)?.id ?? "");
      setSelectedClip("");
      setFrame(0);
    }
    if (switched) {
      setStage(0);
      setShotView("cards");
    }
    if (switched || episodeSwitched || previous.snapshot.revision !== next.snapshot.revision || submitted?.kind==="reopen"||submitted?.kind==="open") {
      // Edits make a receipt historical. Never carry it across workspaces.
      if (switched || episodeSwitched || submitted?.kind === "reopen" || submitted?.kind === "open") setHandoff(undefined);
      setQuality(undefined);
      const nextPlan = compileTimeline(next.snapshot.timeline);
      const moved =
        focus &&
        submitted?.kind === "edit" &&
        submitted.edit.type === "reorder" &&
        !switched &&
        !episodeSwitched &&
        previous?.snapshot.revision === submitted.revision &&
        focus.ticket === frameRequest.current
          ? nextPlan.videoSpans.find((span) => span.clipId === focus.clipId)
          : undefined;
      frameRequest.current += 1;
      movieCache.current = undefined;
      setPreview(undefined);
      setAnimatic(undefined);
      if (moved && focus) {
        const nextFrame = moved.outputStartFrame + Math.min(focus.offsetFrame, moved.outputFrames - 1);
        setSelectedClip(moved.clipId);
        setFrame(nextFrame);
        return focus.refreshPreview ? nextFrame : undefined;
      }
      if(switched||episodeSwitched){
        const saved=recall(next,nextPlan);
        setZoom(saved?.zoom??1);setNormalizeAudio(saved?.normalizeAudio??false);
        if(saved){
          setStage(saved.stage);setShotView(saved.shotView);setSelectedClip(saved.selectedClip);
          setSelectedScene(saved.selectedScene);setFrame(saved.frame);
        }
      }else setFrame((cur) => Math.max(0, Math.min(cur, nextPlan.totalFrames - 1)));
    }
    return undefined;
  }

  useEffect(() => {
    const unsubscribe = window.aivoraV4.onExternalUpdate?.(update => {
      if (latest.current && acceptsProjectRefresh(latest.current,update) && update.snapshot.revision !== latest.current.snapshot.revision) {
        applyProject({kind:"project",...update});
        setStatus(`已同步外部 MCP 提交 · 修订 ${update.snapshot.revision}`);
      }
    });
    return () => unsubscribe?.();
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (settings || !target || target.closest("[role=dialog]") || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName) || target.isContentEditable) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z") {
        if (e.shiftKey && latest.current?.snapshot.canRedo && !actionLock.current) {
          e.preventDefault();
          edit({ type: "redo" }, "重做");
        } else if (!e.shiftKey && latest.current?.snapshot.canUndo && !actionLock.current) {
          e.preventDefault();
          edit({ type: "undo" }, "撤销");
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  async function act(message: DesktopRequest, description: string, focus?: PendingReorderFocus) {
    if (actionLock.current) return;
    actionLock.current = true;
    // Main revokes previews on explicit project open/reopen/close, even at the same revision.
    if (message.kind === "new" || message.kind === "open" || message.kind === "reopen" || message.kind === "close") setGroupSession((epoch) => epoch + 1);
    setActivity(description);
    setFailed(false);
    try {
      const response = await requestWithCloudReview(message);
      if (response.kind === "project") {
        if(!["new","open","reopen"].includes(message.kind)&&!acceptsProjectRefresh(latest.current,response))return;
        const movedFrame = applyProject(response, message, focus);
        setStatus(`${description}完成 · 修订 ${response.snapshot.revision}${response.lastProjectWarning ? ` · ${response.lastProjectWarning}` : ""}`);
        if (movedFrame !== undefined) void seek(movedFrame, true);
      } else if (response.kind === "closed") {
        latest.current = undefined;
        ++frameRequest.current;
        movieCache.current = undefined;
        setProject(undefined);
        setPreview(undefined);
        setAnimatic(undefined);
        setStage(0);
        setStatus("工程已关闭，已提交的编辑已保存。");
      } else if (response.kind === "subtitleExport") setStatus(`SRT 已导出 · ${response.cueCount} 条 · ${response.path}`);
      else if (response.kind === "assetBundleExported") setStatus(`共享资产包已导出 · ${response.manifest.entity.name} · ${response.directory}`);
      else if(response.kind==="projectCopy")setStatus("工程副本已保存到 "+response.directory+"，原工程未切换。");
      else if(response.kind==="seriesExport")setStatus("分集导出 · 新写 "+response.written+" · 复用 "+response.reused+" · 待审看 "+response.directory);
      else if (response.kind === "cancelled") setStatus("已取消，未执行操作。");
    } catch (error) {
      actionFailed(error);
      try {
        const refreshed = await window.aivoraV4.request({ kind: "snapshot" });
        if (refreshed.kind === "project" && acceptsProjectRefresh(latest.current,refreshed)) applyProject(refreshed);
      } catch { /* reopen remains available */ }
    } finally {
      actionLock.current = false;
      setActivity("");
    }
  }

  function edit(command: RevisionEdit, description: string, focus?: ReorderFocus) {
    if (!latest.current) return;
    void act(
      { kind: "edit", projectId: latest.current.snapshot.project.id, revision: latest.current.snapshot.revision, operationId: crypto.randomUUID(), edit: command },
      description,
      command.type === "reorder" && focus ? { ...focus, ticket: frameRequest.current } : undefined,
    );
  }

  function openOrClose(kind: "open" | "close" | "reopen", description: string) {
    if (pendingFrames.current) return;
    if (snapshot && (script !== snapshot.project.scriptText || title.trim() !== snapshot.project.title) && !window.confirm("剧本或剧名尚未保存，继续会丢弃未提交的内容。确定继续？")) return;
    void act({ kind }, description);
  }

  async function seek(nextFrame: number, retainEditStatus = false) {
    const at = latest.current;
    if (!at || !plan?.totalFrames) return;
    const clamped = Math.max(0, Math.min(nextFrame, plan.totalFrames - 1));
    const ticket = ++frameRequest.current;
    const epoch = errorEpoch.current;
    if (++pendingFrames.current === 1) setDecoding(true);
    setFrame(clamped);
    setPreview(undefined);
    setFailed(false);
    try {
      const result = await window.aivoraV4.request({ kind: "frame", projectId: at.snapshot.project.id, revision: at.snapshot.revision, frame: clamped });
      if (result.kind !== "frame" || !acceptsFrame(latest.current?.snapshot, result, ticket, frameRequest.current)) return;
      setPreview({ url: result.url, revision: result.revision, frame: result.frame });
      if (epoch !== errorEpoch.current) return;
      const notes = subtitleNote(result.subtitleNotes);
      if (retainEditStatus) {
        if (notes) setStatus((current) => current + notes);
      } else setStatus(`实际解码帧 ${result.frame + 1} · 修订 ${result.revision}${notes}`);
    } catch (error) {
      if (ticket !== frameRequest.current || epoch !== errorEpoch.current) return;
      setFailed(true);
      setStatus(retainEditStatus ? `镜头顺序已保存，但实际帧预览未完成：${describeError(error)}` : describeError(error));
    } finally { if (--pendingFrames.current === 0) setDecoding(false); }
  }

  async function render(kind: "preview" | "export" | "handoff", autoplay = false, format: HandoffFormat = "otio") {
    const at = latest.current;
    if (!at || !plan?.totalFrames || renderLock.current) return;
    const ticket = ++frameRequest.current;
    const startFrame = frame;
    if (kind === "preview" && movieCache.current?.revision === at.snapshot.revision && movieCache.current.normalized === normalizeAudio) {
      setPreview({ ...movieCache.current, startFrame, autoplay, session: ticket });
      setStatus(`整集预览完成 · 修订 ${at.snapshot.revision}（复用当前预览）${subtitleNote(movieCache.current.subtitleNotes)}`);
      return;
    }
    if (kind === "preview") movieCache.current = undefined;
    renderLock.current = true;
    setRendering(kind === "preview" ? "生成整集预览" : kind === "handoff" ? (format === "kdenlive" ? "核验并导出 Kdenlive 兼容素材包" : "导出可编辑素材包") : "导出 MP4");
    setFailed(false);
    try {
      const scope = { projectId: at.snapshot.project.id, revision: at.snapshot.revision };
      const result = await window.aivoraV4.request(kind === "handoff" ? { kind, ...scope, format,normalizeAudio } : { kind, ...scope, normalizeAudio });
      if(latest.current?.instanceKey!==at.instanceKey||latest.current?.directory!==at.directory)return;
      if (result.kind === "preview") {
        if (acceptsRender(latest.current?.snapshot, result)) {
          if (ticket === frameRequest.current) {
            movieCache.current = { url: result.url, revision: result.revision, normalized: normalizeAudio, subtitleNotes: result.subtitleNotes };
            setPreview({ ...movieCache.current, startFrame, autoplay, session: ticket });
            setStatus(`整集预览完成 · 修订 ${result.revision} · ${ticksToSeconds(result.durationTick).toFixed(2)} 秒${subtitleNote(result.subtitleNotes)}`);
          }
        } else setStatus(`修订 ${result.revision} 的预览已过期，未覆盖当前画面。`);
      } else if (result.kind === "handoff") {
        const isCurrent = acceptsRender(latest.current?.snapshot, result);
        const current = latest.current;
        if (current && current.directory === at.directory && current.instanceKey === at.instanceKey &&
          current.snapshot.project.id === at.snapshot.project.id && current.snapshot.production.activeEpisodeId === at.snapshot.production.activeEpisodeId) setHandoff(result);
        setStatus(
          `${result.format === "kdenlive" ? "Kdenlive 兼容素材包已导出" : "可编辑素材包已导出"} · 修订 ${result.revision}${isCurrent ? "" : "（先前版本）"} · ${
            result.format === "kdenlive" ? "需在接收端核对" : "接收客户端未验证"
          }：${result.result.directory}`,
        );
      } else if (result.kind === "export") {
        const isCurrent = acceptsRender(latest.current?.snapshot, result);
        setQuality(result);
        setStatus(`MP4 已导出 · 修订 ${result.revision}${isCurrent ? "" : "（先前版本）"} · ${ticksToSeconds(result.durationTick).toFixed(2)} 秒：${result.path}${subtitleNote(result.subtitleNotes)}`);
      } else if (result.kind === "cancelled") setStatus("导出已取消。");
    } catch (error) {
      actionFailed(error);
    } finally {
      renderLock.current = false;
      setRendering("");
    }
  }

  async function makeAnimatic(guideVoices: AnimaticVoiceSelection[] = []) {
    const at = latest.current;
    if (!at || renderLock.current) return;
    renderLock.current = true;
    setRendering("生成故事卷预演");
    setFailed(false);
    setAnimatic(undefined);
    try {
      const result = await window.aivoraV4.request({ kind: "animatic", projectId: at.snapshot.project.id, revision: at.snapshot.revision, ...(guideVoices.length ? { guideVoices } : {}) });
      if (result.kind === "animatic" && acceptsRender(latest.current?.snapshot, result)) {
        setAnimatic(result);
        setStatus(`故事卷预演完成 · 修订 ${result.revision} · ${result.receipt.audio === "temporary-guide-voice" ? "本地临时对白，非成片" : "静音计划，非成片"}`);
      } else if (result.kind === "animatic") setStatus("旧修订的预演已过期，未显示到当前稿。");
    } catch (error) {
      actionFailed(error);
    } finally {
      renderLock.current = false;
      setRendering("");
    }
  }
  const syncProject = (response: Extract<DesktopResponse, { kind: "project" }>, notice?: {text:string; failed:boolean}) => {
    if (!acceptsProjectRefresh(latest.current,response)) return;
    applyProject(response);
    if (notice) { setFailed(notice.failed); setStatus(notice.text); }
  };
  const shotCount = visibleShots.length;
  const totalTime = plan ? `${ticksToSeconds(plan.totalTicks).toFixed(2)} s` : "—";
  const currentIntent: ProjectIntent = snapshot?.project.intent ?? {
    aspectRatio: timeline && timeline.height > timeline.width ? "9:16" : "16:9",
    primaryLanguage: "zh-CN",
    visualStyle: "",
    seriesMode: (snapshot?.episodes.length ?? 1) > 1,
    seriesFacts: [],
  };
  return (
    <div className="workspace">
      <header className="topbar">
        <div className="brand">
          <span className="brand-mark">A4</span>
          <div>
            <strong>AIVORA <span>STUDIO</span></strong>
            <small>漫剧与短片制作台 · v4.0</small>
          </div>
        </div>
        <nav aria-label="制作阶段" className="stages">
          {stages.map((name, index) => (
            <button key={name} aria-current={stage === index ? "step" : undefined} className={stage === index ? "stage active" : "stage"} disabled={!snapshot && index !== 0} onClick={() => setStage(index)}>
              <span className="stage-number">0{index + 1}</span>
              {name}
            </button>
          ))}
        </nav>
        <div className="edition">
          <button onClick={() => setSettings(true)}>
            <Settings size={14} strokeWidth={1.75} aria-hidden="true" />模型设置
          </button>
        </div>
      </header>

      <section className="projectbar" aria-label="工程管理">
        <div className="project-info">
          <strong>{snapshot?.project.title ?? "尚未打开工程"}</strong>
          {snapshot && <span className="badge num">{timeline?.width}×{timeline?.height} · {currentIntent.aspectRatio}</span>}
          {project && <small title={project.directory}>{project.directory}</small>}
        </div>
        <div className="row">
          <WorkspaceActions key={project?.instanceKey??project?.directory} snapshot={snapshot} plan={plan} disabled={!!activity||!!rendering}
            act={act} normalizeAudio={normalizeAudio} zoom={zoom} setZoom={setZoom} shotName={shotName}
            locate={(id,n)=>{setStage(3);setSelectedClip(id);void seek(n);}} />
          <button disabled={decoding || !!activity || !!rendering} onClick={() => openOrClose("open", "打开工程")}><FolderOpen size={14} strokeWidth={1.75} aria-hidden="true" />打开工程</button>
          <button disabled={decoding || !snapshot || !!activity || !!rendering} onClick={() => openOrClose("close", "关闭工程")}><XCircle size={14} strokeWidth={1.75} aria-hidden="true" />关闭工程</button>
          <button disabled={decoding || !!activity || !!rendering} onClick={() => openOrClose("reopen", "恢复工程")}><RotateCcw size={14} strokeWidth={1.75} aria-hidden="true" />重新打开</button>
          <span className="separator" />
          <button disabled={!snapshot?.canUndo || !!activity} onClick={() => edit({ type: "undo" }, "撤销")} aria-label="撤销"><Undo2 size={14} strokeWidth={1.75} aria-hidden="true" />撤销</button>
          <button disabled={!snapshot?.canRedo || !!activity} onClick={() => edit({ type: "redo" }, "重做")} aria-label="重做"><Redo2 size={14} strokeWidth={1.75} aria-hidden="true" />重做</button>
        </div>
      </section>

      {settings && <ProviderSettings close={() => setSettings(false)} canConfigureMedia={!snapshot && !activity && !rendering} />}

      <main>
        {snapshot&&project?.instanceKey&&<CloudOrders key={JSON.stringify([project.instanceKey,snapshot.revision])} projectId={snapshot.project.id} revision={snapshot.revision} instanceKey={project.instanceKey} busy={!!activity||!!rendering} onProject={syncProject}/>}
        {snapshot && (
          <div className="episode-strip row wrap">
            <label className="row">
              当前分集
              <select aria-label="当前分集" value={activeEpisodeId ?? ""} disabled={!!activity || !!rendering} onChange={(e) => edit({ type: "selectEpisode", episodeId: e.target.value }, "切换分集")}>
                {snapshot.episodes.map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}
              </select>
            </label>
            <input aria-label="新分集名称" placeholder="新分集名称" value={episodeTitle} onChange={(e) => setEpisodeTitle(e.target.value)} />
            <button disabled={!!activity || !episodeTitle.trim()} onClick={() => { edit({ type: "addEpisode", title: episodeTitle }, "添加分集"); setEpisodeTitle(""); }}>添加分集</button>
            <small>单集与连载共享角色设定、固定音色与故事记忆；切换分集独立保留各集剪辑时间线。</small>
          </div>
        )}

        {!snapshot ? (
          <WelcomeView title={title} setTitle={setTitle} size={size} setSize={setSize} aspectRatio={aspectRatio} setAspectRatio={setAspectRatio} busy={!!activity} act={act} />
        ) : stage === 0 ? (
          <ScriptStageView snapshot={snapshot} title={title} setTitle={setTitle} script={script} setScript={setScript} currentIntent={currentIntent} visualStyleDraft={visualStyleDraft} setVisualStyleDraft={setVisualStyleDraft} targetDurDraft={targetDurDraft} setTargetDurDraft={setTargetDurDraft} busy={!!activity} onNextStage={() => setStage(1)} onProject={syncProject} edit={edit} act={act} />
        ) : stage === 1 ? (
          <AssetsStageView snapshot={snapshot} busy={!!activity} rendering={!!rendering} onNextStage={() => setStage(2)} edit={edit} act={act} />
        ) : stage === 3 ? (
          <Editor snapshot={snapshot} clips={videoClips} plan={plan!} shotName={shotName} selectedClip={selectedClip} setSelectedClip={setSelectedClip} frame={frame} setFrame={setFrame} scrub={(nextFrame) => { ++frameRequest.current; setPreview(undefined); setFrame(nextFrame); }} seek={seek} preview={preview} rendering={rendering} edit={edit} act={act} render={render} cancel={() => void window.aivoraV4.request({ kind: "cancelRender" })} importOverlay={(kind) => void act({ kind: "import", projectId: snapshot.project.id, revision: snapshot.revision, mediaKind: kind === "reference" ? "reference" : undefined }, kind === "reference" ? "导入叠加图片" : "导入叠加视频")} normalizeAudio={normalizeAudio} setNormalizeAudio={setNormalizeAudio} subtitleExport={() => void act({ kind: "subtitleExport", projectId: snapshot.project.id, revision: snapshot.revision }, "导出字幕")} busy={!!activity} frameTick={frameToTick(1, snapshot.timeline.frameRate)} quality={quality?.projectId === snapshot.project.id ? quality : undefined} handoff={handoff?.projectId === snapshot.project.id ? handoff : undefined} importAudio={() => void act({ kind: "import", projectId: snapshot.project.id, revision: snapshot.revision, mediaKind: "audio" }, "导入独立音频")} />
        ) : null}

        {snapshot && (
          <section className="stage-content" hidden={stage !== 2} inert={stage !== 2} style={stage === 2 ? undefined : { display: "none" }}>
            {stage === 2 && <>
            <div className="stage-head">
              <div>
                <p className="eyebrow">03 / SHOTS</p>
                <h1>分镜</h1>
                <p>编排导演分镜计划、预演故事卷，并在卡片或连戏依赖画布中对比采用多候选视频。</p>
              </div>
              <div className="row wrap">
                <button aria-pressed={shotView === "cards"} onClick={() => setShotView("cards")}><LayoutGrid size={14} strokeWidth={1.75} aria-hidden="true" />分镜卡片</button>
                <button aria-pressed={shotView === "canvas"} onClick={() => setShotView("canvas")}><GitBranch size={14} strokeWidth={1.75} aria-hidden="true" />连戏与候选画布</button>
                <button className="primary" onClick={() => setStage(3)}>剪辑<ArrowRight size={14} strokeWidth={1.75} aria-hidden="true" /></button>
              </div>
            </div>
            <DirectorPanel snapshot={snapshot} busy={!!activity} onProject={syncProject} edit={edit} act={act} preview={animatic?.revision === snapshot.revision ? animatic : undefined} rendering={rendering} renderAnimatic={(voices) => void makeAnimatic(voices)} importGuideAudio={() => void act({ kind: "import", projectId: snapshot.project.id, revision: snapshot.revision, mediaKind: "audio" }, "导入临时对白音频")} cancel={() => void window.aivoraV4.request({ kind: "cancelRender" })} onEditing={() => setStage(3)} />
            {adoptedProposal && videoClips.some((clip) => !visibleShots.some((shot) => shot.id === (clip.shotId??clip.id))) && (
              <p className="alert-banner" role="alert">剪辑仍保留以前采用的视频，当前导演计划不会自动删除或替换已有素材。请在剪辑页核对实际成片。</p>
            )}
            </>}
            {/* Only this scoped review/draft owner survives view-only navigation; all other stages unmount. */}
            <RoomCutPanel key={JSON.stringify([project?.directory,snapshot.project.id,snapshot.revision,activeEpisodeId])} snapshot={snapshot} busy={!!activity} edit={edit} />
            <ShotGroupPanel key={JSON.stringify([project?.directory, snapshot.project.id, snapshot.revision, activeEpisodeId, groupSession])} snapshot={snapshot} busy={!!activity} active={stage === 2} edit={edit} />
            {stage === 2 && <>
            <BatchPanel key={JSON.stringify([project?.instanceKey,snapshot.revision,groupSession])} snapshot={snapshot} shotIds={visibleShots.map((shot) => shot.id)} busy={!!activity||!!rendering} act={act} />
            {shotView === "canvas" ? (
              <ShotCanvasView snapshot={snapshot} busy={!!activity || !!rendering} edit={edit} act={act} />
            ) : (
              <div className="shot-groups">
                {visibleScenes.map((scene) => (
                  <section className="panel" key={scene.id}>
                    <h2>{scene.title} <span>{visibleShots.filter((s) => s.sceneId === scene.id).length} 镜</span></h2>
                    <div className="shot-grid tree-indent">
                      {visibleShots.filter((shot) => shot.sceneId === scene.id).map((shot) => {
                        const clip = videoClips.find((c) => (c.shotId??c.id) === shot.id);
                        const asset = snapshot.assets.find((a) => a.id === clip?.assetId);
                        const groupedTake = snapshot.production.takes.find((take) => take.id === clip?.takeId && take.group);
                        return (
                          <article className="shot-card" key={shot.id}>
                            <div className="shot-label">
                              <strong>{shot.title}</strong>
                              <span className={clip ? "badge used" : "badge"}>{clip ? <><CheckCircle2 size={12} strokeWidth={1.75} aria-hidden="true" /> 已采用</> : "○ 待采用"}</span>
                            </div>
                            <div className="shot-thumb">
                              {asset ? <Film size={16} strokeWidth={1.75} aria-hidden="true" /> : <span>未选择视频</span>}
                              {asset && <small>{asset.name}</small>}
                            </div>
                            <label className="field">
                              采用本地素材
                              <select aria-label={`${shot.title} 采用视频`} disabled={!!activity || snapshot.production.takeSelections.some((item) => item.shotId === shot.id && item.locked)} value={groupedTake ? "" : clip?.assetId ?? ""} onChange={(e) => e.target.value && edit({ type: "assignVideo", shotId: shot.id, assetId: e.target.value }, "采用镜头")}>
                                <option value="" disabled>请选择已导入视频</option>
                                {snapshot.assets.filter((a) => a.kind === "video").map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
                              </select>
                            </label>
                            {groupedTake && <small className="tabular">已采用原片区间 {ticksToSeconds(groupedTake.sourceInTick).toFixed(3)}–{ticksToSeconds(groupedTake.sourceOutTick).toFixed(3)}s（组候选）</small>}
                            <TakePanel snapshot={snapshot} shotId={shot.id} busy={!!activity || !!rendering} edit={edit} onProject={syncProject} />
                          </article>
                        );
                      })}
                    </div>
                  </section>
                ))}
              </div>
            )}
            {!adoptedProposal && (
              <section className="panel">
                <div className="row add-row wrap">
                  <select aria-label="新增镜头所在场次" value={effectiveSceneId} onChange={(e) => setSelectedScene(e.target.value)}>
                    {!episodeScenes.length && <option value="">请先创建场次</option>}
                    {episodeScenes.map((scene) => <option key={scene.id} value={scene.id}>{scene.title}</option>)}
                  </select>
                  <input aria-label="新镜头名称" value={shotTitle} placeholder="新镜头名称" onChange={(e) => setShotTitle(e.target.value)} />
                  <button disabled={!!activity || !shotTitle.trim() || !episodeScenes.length} onClick={() => { edit({ type: "addShot", sceneId: effectiveSceneId, title: shotTitle }, "添加镜头"); setShotTitle(""); }}>添加镜头</button>
                </div>
              </section>
            )}
            </>}
          </section>
        )}
      </main>
      <footer className="statusbar">
        <span className={failed ? "status error" : "status"} role="status">
          {failed ? <AlertCircle size={13} strokeWidth={1.75} aria-hidden="true" /> : <CheckCircle2 size={13} strokeWidth={1.75} aria-hidden="true" />}
          {activity || rendering || (decoding && !failed ? "正在解码预览帧，请稍候再切换工程…" : status)}
        </span>
        <span>{snapshot ? `修订 ${snapshot.revision} · ${shotCount} 镜 · ${videoClips.length} 已采用 · ${totalTime}` : "v4 独立 SQLite WAL 工程"}</span>
      </footer>
    </div>
  );
}
