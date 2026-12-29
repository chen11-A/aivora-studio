import { useRef, useState } from "react";
import { compileTimeline, frameToTick, ticksToSeconds } from "../timeline";
import type { DesktopRequest, DesktopResponse, RevisionEdit, Snapshot } from "../app/contracts";
import { Editor } from "./Editor";
import { acceptsFrame, acceptsRender } from "./render-identity";

const stages = ["剧本", "角色场景", "分镜", "剪辑"] as const;
type Project = { directory: string; snapshot: Snapshot };
type Preview = { url: string; revision: number; frame?: number };
const describeError = (error: unknown): string => error instanceof Error ? error.message : String(error);

export function App() {
  const [project, setProject] = useState<Project>();
  const latest = useRef<Project | undefined>(undefined);
  const [stage, setStage] = useState(0);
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
  const [frame, setFrame] = useState(0);
  const frameRequest = useRef(0);

  const snapshot = project?.snapshot;
  const timeline = snapshot?.timeline;
  const plan = timeline ? compileTimeline(timeline) : undefined;
  const videoClips = timeline?.tracks.find((item) => item.kind === "video")?.clips ?? [];
  const shotName = (id: string) => snapshot?.shots.find((shot) => shot.id === id)?.title ?? id;

  function applyProject(response: Extract<DesktopResponse, { kind: "project" }>, submitted?: DesktopRequest) {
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
        submittedScript === scriptDraft.current) setScript(next.snapshot.project.scriptText);
    if (switched) {
      setSelectedScene(next.snapshot.scenes[0]?.id ?? "");
      setSelectedClip("");
      setFrame(0);
      setStage(0);
    }
    if (!previous || previous.directory !== next.directory || previous.snapshot.revision !== next.snapshot.revision) {
      frameRequest.current += 1;
      setPreview(undefined);
      const nextPlan = compileTimeline(next.snapshot.timeline);
      setFrame((frame) => Math.max(0, Math.min(frame, nextPlan.totalFrames - 1)));
    }
  }

  async function act(message: DesktopRequest, description: string) {
    if (actionLock.current) return;
    actionLock.current = true;
    setActivity(description);
    setFailed(false);
    try {
      const response = await window.aivoraV4.request(message);
      if (response.kind === "project") {
        applyProject(response, message);
        setStatus(`${description}完成 · 修订 ${response.snapshot.revision}`);
      } else if (response.kind === "closed") {
        latest.current = undefined;
        setProject(undefined);
        setPreview(undefined);
        setStage(0);
        setStatus("工程已关闭，已提交的编辑已保存。");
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

  function edit(command: RevisionEdit, description: string) {
    if (!latest.current) return;
    void act({ kind: "edit", projectId: latest.current.snapshot.project.id, revision: latest.current.snapshot.revision,
      operationId: crypto.randomUUID(), edit: command }, description);
  }

  function openOrClose(kind: "open" | "close" | "reopen", description: string) {
    if (snapshot && (script !== snapshot.project.scriptText || title.trim() !== snapshot.project.title) &&
        !window.confirm("剧本或剧名尚未保存，继续会丢弃未提交的内容。确定继续？")) return;
    void act({ kind }, description);
  }

  async function seek(nextFrame: number) {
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
      setStatus(`实际解码帧 ${result.frame + 1} · 修订 ${result.revision}`);
    } catch (error) {
      if (ticket !== frameRequest.current) return;
      setFailed(true);
      setStatus(describeError(error));
    }
  }

  async function render(kind: "preview" | "export") {
    const at = latest.current;
    if (!at || !plan?.totalFrames || renderLock.current) return;
    renderLock.current = true;
    ++frameRequest.current;
    setRendering(kind === "preview" ? "生成整集预览" : "导出 MP4");
    setFailed(false);
    try {
      const result = await window.aivoraV4.request({ kind, projectId: at.snapshot.project.id, revision: at.snapshot.revision });
      if (result.kind === "preview") {
        if (acceptsRender(latest.current?.snapshot, result)) {
          setPreview({ url: result.url, revision: result.revision });
          setStatus(`整集预览完成 · 修订 ${result.revision} · ${ticksToSeconds(result.durationTick).toFixed(3)} 秒`);
        } else {
          setStatus(`修订 ${result.revision} 的预览已过期，未覆盖当前画面。`);
        }
      } else if (result.kind === "export") {
        const isCurrent = acceptsRender(latest.current?.snapshot, result);
        setStatus(`MP4 已导出 · 修订 ${result.revision}${isCurrent ? "" : "（先前版本）"} · ${ticksToSeconds(result.durationTick).toFixed(3)} 秒：${result.path}`);
      } else if (result.kind === "cancelled") {
        setStatus("导出已取消。");
      }
    } catch (error) {
      setFailed(true);
      setStatus(describeError(error));
    } finally { renderLock.current = false; setRendering(""); }
  }

  const shotCount = snapshot?.shots.length ?? 0;
  const assetCount = snapshot?.assets.length ?? 0;
  const totalTime = plan ? ticksToSeconds(plan.totalTicks).toFixed(3) + " s" : "—";

  return (
    <div className="workspace">
      <header className="topbar">
        <div className="brand"><span className="brand-mark">A</span><div><strong>AIVORA <span>STUDIO</span></strong><small>本地制作台 · v4 Phase 0</small></div></div>
        <nav aria-label="制作阶段" className="stages">
          {stages.map((name, index) => <button key={name} aria-current={stage === index ? "step" : undefined}
            className={stage === index ? "stage active" : "stage"} disabled={!snapshot && index !== 0}
            onClick={() => setStage(index)}><span className="stage-number">0{index + 1}</span>{name}</button>)}
        </nav>
        <div className="edition"><i /> 离线工程</div>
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
      <main>
        {!snapshot ? <div className="welcome">
          <p className="eyebrow">START A PROJECT</p><h1>从剧本到成片</h1>
          <p className="lead">创建全新的 v4 工程，导入本地视频，组织场次、裁切镜头并导出实际 MP4。无需外部模型或付费调用。</p>
          <label className="field">剧名<input aria-label="新工程剧名" value={title} onChange={event => setTitle(event.target.value)} /></label>
          <div className="row">
            <button className="primary" disabled={!!activity || !title.trim()} onClick={() => void act({ kind: "new", title, fixture: false }, "创建工程")}>创建空工程</button>
            <button disabled={!!activity || !title.trim()} onClick={() => void act({ kind: "new", title, fixture: true }, "创建示范工程")}>创建两场四镜示范</button>
          </div>
          <p className="hint">示范仅预置场次和镜头结构，视频需从本地导入；不会用占位画面冒充成片。</p>
        </div> : stage === 0 ? <section className="stage-content">
          <div className="stage-head"><div><p className="eyebrow">01 / SCRIPT</p><h1>剧本</h1><p>把故事写在工程里；保存后可撤销、重开恢复。</p></div>
            <button className="primary" onClick={() => setStage(1)}>角色场景 →</button></div>
          <div className="panel script-panel">
            <label className="field">剧名<div className="row"><input aria-label="剧名" value={title} onChange={e => setTitle(e.target.value)} />
              <button disabled={!!activity || !title.trim() || title.trim() === snapshot.project.title} onClick={() => edit({ type: "renameProject", title: title.trim() }, "保存剧名")}>保存剧名</button></div></label>
            <label className="field fill">剧本原文<textarea aria-label="剧本原文" placeholder="在此输入或粘贴剧本…" value={script} onChange={event => setScript(event.target.value)} /></label>
            <div className="row between"><small>{script.length} 字 · {script === snapshot.project.scriptText ? "已保存" : "未应用"}</small>
              <button className="primary" disabled={!!activity || script === snapshot.project.scriptText} onClick={() => edit({ type: "editScript", scriptText: script }, "保存剧本")}>保存剧本</button></div>
          </div>
        </section> : stage === 1 ? <section className="stage-content">
          <div className="stage-head"><div><p className="eyebrow">02 / ASSETS</p><h1>角色场景</h1><p>建立场次，导入真实媒体，原始视频文件保持不变。</p></div>
            <button className="primary" onClick={() => setStage(2)}>分镜 →</button></div>
          <div className="columns">
            <section className="panel"><h2>场次 <span>{snapshot.scenes.length}</span></h2>
              {snapshot.scenes.map((scene, index) => <div className="list-item" key={scene.id}><span className="index">{String(index + 1).padStart(2, "0")}</span><div><strong>{scene.title}</strong><small>{snapshot.shots.filter(shot => shot.sceneId === scene.id).length} 个镜头</small></div></div>)}
              {snapshot.scenes.length === 0 && <p className="hint">尚无场次，请添加场次。</p>}
              <div className="row add-row"><input aria-label="新场次名称" placeholder="新场次名称" value={sceneTitle} onChange={e => setSceneTitle(e.target.value)} />
                <button disabled={!!activity || !sceneTitle.trim()} onClick={() => { edit({ type: "addScene", title: sceneTitle }, "添加场次"); setSceneTitle(""); }}>添加场次</button></div>
            </section>
            <section className="panel"><div className="row between"><h2>本地视频 <span>{assetCount}</span></h2>
              <button className="primary" disabled={!!activity} onClick={() => void act({ kind: "import", projectId: snapshot.project.id, revision: snapshot.revision }, "导入视频")}>导入视频</button></div>
              {snapshot.assets.map(asset => <div className="list-item" key={asset.id}><span className="asset-icon">▶</span><div><strong title={asset.name}>{asset.name}</strong><small>{asset.durationTick !== undefined ? ticksToSeconds(asset.durationTick).toFixed(3) + " 秒" : "未探测时长"} · {(asset.byteLength / 1024 / 1024).toFixed(2)} MB</small></div></div>)}
              {!assetCount && <p className="hint">请选择电脑上的视频文件。</p>}
              <p className="hint">当前基础版不提供角色或场景 AI 生图；只管理本地媒体和场次。</p>
            </section>
          </div>
        </section> : stage === 2 ? <section className="stage-content">
          <div className="stage-head"><div><p className="eyebrow">03 / SHOTS</p><h1>分镜</h1><p>为每个镜头选择一个已导入的视频，形成连续主画面轨。</p></div>
            <button className="primary" onClick={() => setStage(3)}>剪辑 →</button></div>
          <div className="shot-groups">
            {snapshot.scenes.map(scene => <section className="panel" key={scene.id}>
              <h2>{scene.title} <span>{snapshot.shots.filter(s => s.sceneId === scene.id).length} 镜</span></h2>
              <div className="shot-grid">
                {snapshot.shots.filter(shot => shot.sceneId === scene.id).map(shot => {
                  const clip = videoClips.find(clip => clip.id === shot.id);
                  const asset = snapshot.assets.find(asset => asset.id === clip?.assetId);
                  return <article className="shot-card" key={shot.id}>
                    <div className="shot-label"><strong>{shot.title}</strong><span className={clip ? "badge used" : "badge"}>{clip ? "已采用" : "待采用"}</span></div>
                    <div className="shot-thumb"><span>{asset ? "▶" : "未选择视频"}</span>{asset && <small>{asset.name}</small>}</div>
                    <label className="field">采用本地素材<select aria-label={`${shot.title} 采用视频`} disabled={!!activity}
                      value={clip?.assetId ?? ""} onChange={e => e.target.value && edit({ type: "assignVideo", shotId: shot.id, assetId: e.target.value }, "采用镜头")}>
                      <option value="" disabled>请选择已导入视频</option>
                      {snapshot.assets.filter(a => a.kind === "video").map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
                    </select></label>
                  </article>;
                })}
              </div>
            </section>)}
          </div>
          <section className="panel row add-row">
            <select aria-label="新增镜头所在场次" value={selectedScene || snapshot.scenes[0]?.id || ""} onChange={e => setSelectedScene(e.target.value)}>
              {!snapshot.scenes.length && <option value="">请先创建场次</option>}
              {snapshot.scenes.map(scene => <option key={scene.id} value={scene.id}>{scene.title}</option>)}
            </select>
            <input aria-label="新镜头名称" value={shotTitle} placeholder="新镜头名称" onChange={e => setShotTitle(e.target.value)} />
            <button disabled={!!activity || !shotTitle.trim() || !snapshot.scenes.length} onClick={() => {
              edit({ type: "addShot", sceneId: selectedScene || snapshot.scenes[0]!.id, title: shotTitle }, "添加镜头"); setShotTitle("");
            }}>添加镜头</button>
          </section>
        </section> : <Editor snapshot={snapshot} clips={videoClips} plan={plan!}
          shotName={shotName} selectedClip={selectedClip} setSelectedClip={setSelectedClip}
          frame={frame} setFrame={setFrame} scrub={(nextFrame) => { ++frameRequest.current; setPreview(undefined); setFrame(nextFrame); }} seek={seek} preview={preview} rendering={rendering}
          edit={edit} render={render} cancel={() => void window.aivoraV4.request({ kind: "cancelRender" })}
          busy={!!activity} frameTick={frameToTick(1, snapshot.timeline.frameRate)} />}
      </main>
      <footer className="statusbar"><span className={failed ? "status error" : "status"} role="status">{activity || rendering || status}</span>
        <span>{snapshot ? `修订 ${snapshot.revision} · ${shotCount} 镜 · ${videoClips.length} 已采用 · ${totalTime}` : "v4 独立工程格式"}</span>
      </footer>
    </div>
  );
}
