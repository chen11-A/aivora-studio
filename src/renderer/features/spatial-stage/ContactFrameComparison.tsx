import { calibrationIdentity, contactBindingIssue, visibleRetainingEdge } from "@shared/spatial-calibration";
import { contactObservations, observedCalibrationIssue, scopeIssue } from "@shared/contact-observation";
import type { ActionAttempt } from "@shared/types/candidate-video-review";
import { tailWindow } from "@shared/reading-plan";
import { contactSide, contactLink, rememberContactSide } from "./contact-tail-direction";
import { ContactTrail } from "./ContactTrail";
import { priorMarks, type Landmark } from "./contact-trail";
import { ContactGoalReview } from "./ContactGoalReview";
import { guidedMotion, inPicture, pageTransform, type ContactGuide } from "./contact-projection";
import { ContrastSuggestion, PageSuggestion } from "./ContrastSuggestion";
import { useCallback, useEffect, useRef, useState } from "react";
import { resolveActiveVisualTake, resolveShotTrimWindow } from "@shared/media-selection";
import type { ProjectWorkspace, Shot } from "@shared/types/domain";
import { getDesktopClient } from "../../lib/desktop-client";

import { alignmentBasis, REVIEW_PHASES, validPage, type PagePoint as Point, type PageAlignment, type GoalReview } from "@shared/spatial-calibration";
import { captureWorkspaceReply } from "../../store/studio-session";

type SavedMarks = {
  guide?:ContactGuide;
  contact:boolean;
  mirrored:boolean;
  projectId:string;
  choices:NonNullable<ProjectWorkspace["endFrameCandidates"]>;
  alignment?: PageAlignment;
  phases: PageAlignment[];
  phase: PageAlignment["phase"];
  row?: ActionAttempt;
  unlinked: boolean;
  save: (stage: Point[], real: Point[], sourceSec: number, stageAspect: number, witnesses: Point[], preserveThrough: boolean, protectedRect?: PageAlignment["protectedRect"], gripObserved?:boolean, goalReview?:GoalReview, motion?:PageAlignment["motion"]) => Promise<void>;
  stageAspect: number;
  bind?: () => Promise<string>;
  invalidate:()=>void;
  bindingIssue?: string;
  frame?: number;
};
type Props = {
  workspace: ProjectWorkspace;
  shot: Shot;
  time: number;
  playing: boolean;
  mirrored: boolean;
  side?: "left"|"right";
  readGuide: () => ContactGuide | undefined;
  capture: () => HTMLCanvasElement | null;
  onRecall?: (time: number, mirrored: boolean) => void;
};
const button = "rounded bg-[var(--bg-hover)] px-2 py-1 disabled:opacity-40 hover:text-teal-400";
const corners = ["左上", "右上", "右下", "左下"];

export function ContactFrameComparison(props: Props) {
  const { workspace, shot, mirrored } = props;
  const [choice, setChoice] = useState("");
  const [selection,setSelection]=useState("");
  const [phase, setPhase] = useState<PageAlignment["phase"]>("夹紧");
  const versions = workspace.takes.filter(t => t.shotId === shot.id && t.kind === "video" && !t.rejected && !!t.mediaSha256);
  const active = resolveActiveVisualTake(shot, workspace.takes);
  const take = versions.find(t => t.id === (choice || active?.id));
  if (!versions.length) return <p>真实帧对照需要本镜带文件摘要的可用视频。</p>;
  const evidence=contactObservations(workspace.project.id,shot,take);
  const row=evidence.rows.find(a=>selection===JSON.stringify([take?.id,evidence.revision,a.id]));
  const key = JSON.stringify([phase, workspace.project.id, alignmentBasis(shot, workspace), take?.id, take?.mediaSha256, take?.mediaPath, mirrored, row?.id, take?.candidateReview?.revision]);
  return <>
    <label>对照底片（仅本地，不改变采用版本）
      <select aria-label="对照底片" className="ml-2 bg-[var(--bg-inset)]" value={take?.id ?? ""}
        onChange={e => { rememberContactSide(shot,props.side); setChoice(e.target.value); }}>
        <option value="" disabled>请选择本镜视频</option>
        {versions.map(t => <option key={t.id} value={t.id}>v{t.versionNumber} · {t.isSelected ? "当前" : "候选"}</option>)}
      </select>
    </label>
    {evidence.issue && <p className="text-amber-400">{evidence.issue}</p>}
    {!!evidence.rows.length && <label className="block">实片动作 · 仅本次审片
      <select aria-label="实片动作尝试" className="max-w-full bg-[var(--bg-inset)]" value={row ? selection : ""}
        onChange={e=>{rememberContactSide(shot,props.side);setSelection(e.currentTarget.value);}}>
        <option value="">只看单帧，不关联动作</option>
        {evidence.rows.map((a,i)=><option key={a.id} value={JSON.stringify([take?.id,evidence.revision,a.id])}>
          {i+1} · {a.action} · {a.start}–{a.end}s · 作者记录{a.outcome}
        </option>)}
      </select>
    </label>}
    {row && <p>源片 {row.start} 秒起 · 待核夹点 {row.contact} 秒 · 核对位移 {row.motion} 秒 · {row.end} 秒前。
      {row.pauseFrom!==undefined && "前导停顿 "+row.pauseFrom+" 秒起，"+row.pauseChoice+"。"}
      {row.outcome!=="完成" && "本次未确认完成，重新夹稳请另记一次。"}{row.note}</p>}
    <label className="block">预演节点
      <select aria-label="标定节点" className="ml-2 bg-[var(--bg-inset)]" value={phase}
        onChange={e => {rememberContactSide(shot,props.side); setPhase(e.target.value as PageAlignment["phase"]);}}>
        {REVIEW_PHASES.map(name => <option key={name}>{name}</option>)}
      </select>
    </label>
    {take?.mediaSha256 && <FrameSession key={key} phase={phase} {...props} path={take.mediaPath} hash={take.mediaSha256} takeId={take.id}
      row={row} unlinked={!row && (!!evidence.issue || !!evidence.rows.length)} />}
  </>;
}

function FrameSession({ workspace, shot, time, playing, mirrored, capture, readGuide, path, hash, takeId, onRecall, phase, side, row, unlinked }: Props & {
  path: string; hash: string; takeId: string; phase: PageAlignment["phase"];
  row?:ActionAttempt; unlinked:boolean;
}) {
  const [still, setStill] = useState<{ url: string; time: number; aspect: number; guide?:ContactGuide } | null>(null);
  const [record, setRecord] = useState<{ basis: string; version: number; phases:PageAlignment[] } | null>(null);
  const projectId = workspace.project.id, sceneId = shot.sceneId;
  const content = alignmentBasis(shot, workspace);
  const reviewRevision = workspace.takes.find(t=>t.id===takeId)?.candidateReview?.revision;
  const reply = captureWorkspaceReply();
  const revision=useRef(0);
  useEffect(()=>()=>{revision.current++;},[time,side]);
  useEffect(() => {
    let active = true;
    async function load() {
      const [profile, bytes] = await Promise.all([
        getDesktopClient().v33SpatialGetSceneProfile({ projectId, sceneId }),
        crypto.subtle.digest("SHA-256",new TextEncoder().encode(content)),
      ]);
      if (!active) return;
      const basis = Array.from(new Uint8Array(bytes), n => n.toString(16).padStart(2,"0")).join("");
      const phases = profile?.pageAlignments?.filter(a => a.takeId === takeId && a.shotId === shot.id &&
        a.attempt?.id===row?.id && (!row || a.attempt?.revision===reviewRevision)) ?? [];
      setRecord({ basis, version: profile?.version ?? 0, phases });
    }
    void load().catch(() => { if (active) setError("无法读取标定记录，仅能临时对照。"); });
    return () => { active = false; };
  }, [content, sceneId, projectId, takeId, shot.id, phase, row?.id, reviewRevision]);
  const saved = record?.phases.find(a=>a.phase===phase);
  const phases = record?.phases.filter(a=>a.mediaSha256===hash && a.basis===record?.basis && a.mirrored===mirrored) ?? [];
  const usable = saved && saved.mediaSha256 === hash && saved.basis === record?.basis ? saved : undefined;
  const sameTime = usable && usable.previewSec === time && usable.mirrored === mirrored;
  const aligned = still && usable && sameTime && Math.abs(usable.stageAspect - still.aspect) < 0.005 ? usable : undefined;
  const tail = tailWindow(shot);
  const bindingIssue = usable && tail ? observedCalibrationIssue(workspace,shot,usable,true) ??
    contactBindingIssue(usable,tail.locked,side,tail.lockUntilSec) ?? undefined : "请先核对夹点与补拍抽向。";
  async function bind() {
    if (!usable || !aligned || bindingIssue || !tail || !side) throw Error("请先核对标定和抽向。");
    const stamp=revision.current;
    const bytes = await crypto.subtle.digest("SHA-256",new TextEncoder().encode(calibrationIdentity(usable)));
    if (stamp!==revision.current || !reply.active() || contactSide(shot)!==side) throw Error("镜头或方向已切换，请重新核对。");
    rememberContactSide(shot,side,{takeId,sourceSha:hash,calibrationSha:Array.from(new Uint8Array(bytes),
      n=>n.toString(16).padStart(2,"0")).join(""),frame:tail.locked-1,edgeSeen:visibleRetainingEdge(usable.witnesses)});
    return "仅绑定夹持起帧和预演抽向。实际抽取与停留仍需看回片，请在本镜 Flow 确认页复核。";
  }
  async function save(stage: Point[], real: Point[], sourceSec: number, stageAspect: number, witnesses: Point[], preserveThrough: boolean, protectedRect?: PageAlignment["protectedRect"], gripObserved?:boolean, goalReview?:GoalReview, motion?:PageAlignment["motion"]) {
    if (!record || !reply.active()) throw Error("作品已切换或档案未读取，请重新核对。");
    const pageAlignment: PageAlignment = {
      shotId: shot.id, takeId, mediaSha256: hash, mirrored, previewSec: time, sourceSec, stageAspect,
      phase, stage, real, basis: record.basis, witnesses, preserveThrough, protectedRect, gripObserved, goalReview, motion,
      ...(row && reviewRevision ? {attempt:{id:row.id,revision:reviewRevision}} : {}),
    };
    const issue=observedCalibrationIssue(workspace,shot,pageAlignment);
    if (issue) throw Error(issue);
    const updated = await getDesktopClient().v33SpatialSaveSceneProfile({
      projectId, sceneId, expectedVersion: record.version, pageAlignment,
    });
    if (reply.active() && contactLink(shot)?.takeId===takeId) rememberContactSide(shot,contactSide(shot));
    if (reply.active()) setRecord({ basis: record.basis, version: updated.version,
      phases:[...record.phases.filter(a=>a.phase!==phase), pageAlignment] });
  }
  const [error, setError] = useState("");
  const trim = resolveShotTrimWindow(shot);
  const active = still && !playing && still.time === time;
  useEffect(() => { if (!active) setStill(null); }, [active]);
  function snapshot() {
    setError("");
    try {
      const canvas = capture();
      if (!canvas?.width || !canvas.height) throw Error();
      const gl = canvas.getContext("webgl2");
      if (!gl || gl.isContextLost()) throw Error();
      // Copy in the same task as WebGL draw; the drawing buffer is transient.
      const copy = document.createElement("canvas");
      copy.width = canvas.width;
      copy.height = canvas.height;
      const ctx = copy.getContext("2d");
      if (!ctx) throw Error();
      if (mirrored) ctx.setTransform(-1,0,0,1,copy.width,0);
      ctx.drawImage(canvas,0,0);
      setStill({ url: copy.toDataURL(), time, aspect: copy.width / copy.height, guide:readGuide() });
    } catch {
      setError("无法读取当前三维帧，请检查 WebGL 后重试。");
    }
  }
  return <section className="my-2 space-y-1 rounded-md border border-[var(--border-subtle)] p-2">
    {!!phases.length && <p>本版同向标点 · {phases.map(m=>m.phase+" "+m.sourceSec.toFixed(3)+"s").join(" / ")}</p>}
    {saved && !usable && <p>机位、底片或动作已变化，上次标定失效。</p>}
    {usable && !sameTime && <button type="button" className={button}
      onClick={() => onRecall?.(usable.previewSec, usable.mirrored)}>
      定位上次标定 · 预演 {usable.previewSec.toFixed(3)} 秒 · {usable.mirrored ? "镜像" : "正向"}
    </button>}
    {active && sameTime && !aligned && <p>三维裁窗已变化，请重新标记。</p>}
    <button type="button" className={button} aria-expanded={Boolean(active)}
      onClick={() => {revision.current++; if(active) setStill(null);else snapshot();}}>
      {active ? "收起对照" : "暂停并对照本镜真实帧"}
    </button>
    {error && <p role="alert">{error}</p>}
    {active && still && <LocalClip projectId={workspace.project.id} path={path} hash={hash}
      marks={{ guide:still.guide,projectId,mirrored,contact:phase==="夹紧",row,unlinked,
        choices:workspace.endFrameCandidates?.filter(f=>f.shotId===shot.id && f.episodeId===shot.episodeId) ?? [],
        alignment: aligned, phase, phases, save, stageAspect: still.aspect, bind, bindingIssue,
        invalidate:()=>{revision.current++;if(contactLink(shot)) rememberContactSide(shot,side);},
        frame: tail && phase==="夹紧" ? tail.locked-1 : undefined }} still={still.url} time={still.time} trim={trim} />}
  </section>;
}

type ClipProps = {
  marks: SavedMarks;
  projectId: string;
  path: string;
  hash: string;
  still: string;
  time: number;
  trim: ReturnType<typeof resolveShotTrimWindow>;
};

function LocalClip({ marks, projectId, path, hash, still, time, trim }: ClipProps) {
  const [url, setUrl] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    let objectUrl = "";
    async function open() {
      const src = getDesktopClient().mediaUrl(projectId, path);
      if (new URL(src).protocol !== "aivora-media:") throw Error("仅支持桌面端本地素材。");
      const res = await fetch(src, { signal: controller.signal, cache: "no-store", redirect: "error" });
      if (res.status !== 200) throw Error("无法读取本镜原片，请检查文件是否存在。");
      const bytes = await res.arrayBuffer();
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
      if (controller.signal.aborted) return;
      if (Array.from(digest, n => n.toString(16).padStart(2,"0")).join("") !== hash.toLowerCase()) {
        throw Error("文件内容已变化，请重新导入并选定版本后再标定。");
      }
      objectUrl = URL.createObjectURL(new Blob([bytes], { type: res.headers.get("Content-Type") || "video/mp4" }));
      setUrl(objectUrl);
    }
    void open().catch((reason: unknown) => {
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : "无法核验本地视频。");
    });
    return () => { controller.abort(); if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [projectId, path, hash]);
  if (error) return <p role="alert" className="text-amber-400">{error}</p>;
  if (!url) return <p>正在核验本地选版…</p>;
  return <FramePicker key={marks.alignment?.sourceSec ?? "new"} marks={marks} url={url} still={still} time={time} trim={trim} />;
}

function FramePicker({ url, still, time, trim, marks }: Pick<ClipProps,"still"|"time"|"trim"|"marks"> & { url: string }) {
  const video = useRef<HTMLVideoElement>(null);
  const [duration, setDuration] = useState(0);
  const [error, setError] = useState("");
  const [target, setTarget] = useState<number | null>(marks.alignment?.sourceSec ?? null);
  const [frame, setFrame] = useState<{ url: string; at: number; aspect:number } | null>(null);
  const start = trim.trimInSec;
  const end = Math.min(duration, trim.trimOutSec);
  const last = Math.max(start, end - 0.001);
  const mapped = start + time * trim.playbackRate;
  const at = Math.max(start, Math.min(last, target ?? mapped));
  const outside=marks.row && scopeIssue(marks.row,marks.phase,at);
  const readFrame = useCallback(() => {
    const v = video.current;
    if (!v || !duration || v.seeking || v.readyState < 2 || Math.abs(v.currentTime - at) > 0.002) return;
    try {
      const image = document.createElement("canvas");
      const scale = Math.min(1, 1920 / Math.max(v.videoWidth,v.videoHeight));
      image.width = Math.round(v.videoWidth * scale);
      image.height = Math.round(v.videoHeight * scale);
      const ctx = image.getContext("2d");
      if (!ctx || !image.width || !image.height) throw Error();
      ctx.drawImage(v,0,0,image.width,image.height);
      setFrame({url:image.toDataURL(),at,aspect:image.width/image.height});
    } catch { setError("无法解码这一帧，请检查本地视频。"); }
  }, [at, duration]);
  useEffect(() => {
    const v = video.current;
    if (!duration || !v || end <= start) return;
    setFrame(null);
    if (Math.abs(v.currentTime - at) < 0.0001) readFrame();
    else v.currentTime = at;
  }, [duration, at, start, end, readFrame]);
  if (error) return <p role="alert" className="text-amber-400">{error}</p>;
  return <>
    <video hidden muted playsInline preload="auto" src={url} ref={video}
      onLoadedMetadata={event => {
        const d = event.currentTarget.duration;
        if (!Number.isFinite(d) || d <= start) setError("源片长度无法覆盖当前裁入点，请检查选版和剪点。");
        else setDuration(d);
      }}
      onLoadedData={readFrame} onSeeked={readFrame}
      onError={() => setError("本地视频无法解码，请检查文件格式。")} />
    <p>预演 {time.toFixed(3)} 秒 · 选版源片 {at.toFixed(3)} 秒
      {target !== null ? "（手动定位）" : mapped >= end && duration > 0 ? "（已到裁段末尾）" : "（按剪点和变速定位）"}</p>
    <div className="flex items-center gap-1">
      <input type="range" className="min-w-0 flex-1 accent-teal-400" aria-label="真实源片定位时间"
        min={start} max={last} value={at} step="any" disabled={!duration}
        onChange={event => {marks.invalidate(); setTarget(Number(event.currentTarget.value));}} />
      {marks.frame !== undefined && <button type="button" className={button}
        onClick={()=>{marks.invalidate();setTarget((marks.frame!+0.5)/24);}}>24 帧原片 · 保留末帧 {marks.frame}</button>}
      <button type="button" className={button} onClick={() => {marks.invalidate();setTarget(null);}}>跟随预演</button>
    </div>
    {marks.row && <button type="button" className={button} onClick={()=>{marks.invalidate();
      setTarget(marks.phase==="入镜" ? marks.row!.pauseFrom ?? marks.row!.start :
        marks.phase==="夹紧" ? marks.row!.contact : marks.row!.motion);}}>定位这次观察的{marks.phase==="停留"?"带动起点":marks.phase}</button>}
    {outside && <p role="alert" className="text-amber-400">{outside}</p>}
    {frame && frame.at === at
      ? <Calibration key={at} marks={marks} at={at} real={frame.url} still={still} url={url}
          aspect={frame.aspect} prior={outside || marks.unlinked ? undefined : priorMarks(marks.phases.filter(m=>m.sourceSec>=start && m.sourceSec<end &&
            Math.abs(m.stageAspect-marks.stageAspect)<.005),marks.phase,time,at,marks.row)} />
      : <p>正在定位视频帧…</p>}
    <p className="text-[var(--text-muted)]">叠合仅核对书页，接触和遮挡仍需看片。本地按每版每次尝试保存节点，切换会丢弃未存标点。{marks.unlinked?"请选择对应尝试再做跨帧对照。":!marks.row?"未关联尝试，标点只作位置参考。":""}</p>
  </>;
}

function Calibration({ real, still, marks, at, url, aspect, prior }: {
  real:string; still:string; marks:SavedMarks; at:number; url:string; aspect:number; prior?:PageAlignment;
}) {
  const restored = marks.alignment?.sourceSec === at ? marks.alignment : null;
  const [source, setSource] = useState<Point[]>(restored?.stage ?? []);
  const [target, setTarget] = useState<Point[]>(restored?.real ?? []);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState("");
  const [witnesses, setWitnesses] = useState<Point[]>(restored?.witnesses ?? []);
  const [motion,setMotion]=useState<PageAlignment["motion"]>(restored?.motion);
  const [picking,setPicking]=useState<Landmark>();
  const [observed,setObserved]=useState(restored?.gripObserved??false);
  const [review,setReview]=useState<GoalReview|undefined>(restored?.goalReview);
  const [preserveThrough, setPreserveThrough] = useState(restored?.preserveThrough ?? false);
  const [zone,setZone] = useState<Point[]>(restored?.protectedRect ?? []);
  const [markZone,setMarkZone] = useState(false);
  const protectedRect:PageAlignment["protectedRect"] = zone[0] && zone[1] ? [zone[0],zone[1]] : undefined;
  const observedGrip=marks.contact ? observed : undefined;
  const saved = restored && !markZone && !picking && JSON.stringify([source,target,witnesses,preserveThrough,protectedRect,observedGrip,review,motion]) ===
    JSON.stringify([restored.stage,restored.real,restored.witnesses,restored.preserveThrough,restored.protectedRect,restored.gripObserved,restored.goalReview,restored.motion]);
  const [grip, edgeA, edgeB] = witnesses;
  const edgeVisible = visibleRetainingEdge(witnesses);
  const [opacity, setOpacity] = useState(45);
  const [size, setSize] = useState<[number,number]>([0,0]);
  const panel = useRef<HTMLDivElement>(null);
  const pickingReal = !validPage(target);
  const pickingScene = !pickingReal && !validPage(source);
  const points = pickingScene ? source : target;
  const setPoints = pickingScene ? setSource : setTarget;
  const overlay = !pickingReal && !pickingScene;
  const transform = pageTransform(source,target)?.css(...size);
  const model=marks.guide ? guidedMotion(marks.guide,source,target) : null;
  const stage=marks.guide?.page;
  function changeAlignment(resetGrip=true) {
    marks.invalidate();
    if (resetGrip) setObserved(false);
    if (review) setReview({...review,checked:false});
    setMessage("");
  }
  useEffect(() => {
    if (!panel.current) return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setSize([entry.contentRect.width,entry.contentRect.height]);
    });
    observer.observe(panel.current);
    return () => observer.disconnect();
  }, []);
  return <>
    <div className="flex flex-wrap items-center gap-1">
      <strong>{pickingReal ? "① 真实帧" : pickingScene ? "② 三维帧" : "③ 四角叠合"}</strong>
      {!overlay && <span>同一书页 · {points.length}/4 · 下一点 {corners[points.length] ?? "请撤销重选"}</span>}
      <button type="button" className={button} disabled={!target.length || markZone}
        onClick={() => {
          changeAlignment();setPicking(undefined);
          if(witnesses.length) setWitnesses(witnesses.slice(0,-1));
          else { setMotion(undefined); if(source.length) setSource(source.slice(0,-1)); else setTarget(target.slice(0,-1)); }
        }}>撤销</button>
      <button type="button" className={button} onClick={() => { changeAlignment();setPicking(undefined);setMotion(undefined);setReview(undefined);setSource([]); setTarget([]); setWitnesses([]); setPreserveThrough(false); setMarkZone(false); setZone([]); }}>重标</button>
    </div>
    {prior?.phase==="夹紧" && prior.gripObserved!==true && <p className="text-amber-400">上一节点未确认夹持，仅用作跟踪参考。</p>}
    {!markZone && !picking && <ContactTrail key={prior ? calibrationIdentity(prior) : "none"} real={real} prior={prior} url={url}
      at={at} aspect={aspect} sight={{real:target,witnesses,motion}}
      onAdopt={suggestion=>{
        changeAlignment();
        if(!target.length && validPage(suggestion.real)){
          setTarget(suggestion.real);
          if(stage && validPage(stage) && stage.every(inPicture)) setSource(stage);
        }
        if(!witnesses.length) setWitnesses(suggestion.witnesses);
        const spine=motion?.spine ?? suggestion.motion?.spine;
        const paper=motion?.paper ?? suggestion.motion?.paper;
        if(spine || paper) setMotion({spine,paper});
      }}/>}
    {!overlay && <p>在两幅图中依次点同一页的左上、右上、右下、左下角。局部特写可手标同一平面上可对应的四点。书页弯曲或对应不明时请换帧。</p>}
    {!target.length && <PageSuggestion real={real} page={stage} mirrored={marks.mirrored}
      onPick={(real,scene)=>{changeAlignment();setTarget(real);setSource(scene);}}/>}
    {pickingScene && stage && validPage(stage) && stage.every(inPicture) && <button type="button" className={button}
      onClick={()=>{changeAlignment();setSource(stage);}}>用三维相机投影压页四角</button>}
    {!source.length && !pickingScene && <ContrastSuggestion real={real} points={target} onPick={p=>{changeAlignment();setTarget([...target.slice(0,-1),p]);}}/>}
    <div ref={panel} className={"relative isolate overflow-hidden rounded bg-black " + (overlay ? "" : "cursor-crosshair")}
      onClick={event => {
        if (overlay ? !transform || (!picking && !markZone && witnesses.length >= 3) : points.length >= 4) return;
        const rect = event.currentTarget.getBoundingClientRect();
        if (!rect.width || !rect.height) return;
        changeAlignment(!markZone);
        const clicked: Point = [(event.clientX-rect.left)/rect.width,(event.clientY-rect.top)/rect.height];
        if (overlay && picking) {
          setMotion({...motion,[picking]:clicked});
          setPicking(undefined);
        } else if (overlay && markZone) {
          const [origin]=zone;
          if (origin && (clicked[0]-origin[0]<0.01 || clicked[1]-origin[1]<0.01)) return;
          setZone([...zone,clicked]);
          if (origin) setMarkZone(false);
        } else if (overlay) setWitnesses([...witnesses, clicked]);
        else setPoints([...points, clicked]);
      }}>
      <img key={pickingScene ? "scene" : "frame"} draggable={false} className="block w-full select-none" src={pickingScene ? still : real}
        alt={pickingScene ? "三维预演书页标定" : "本镜选版源片书页标定"} />
      {overlay && transform && <img draggable={false} alt="按书页四角配准的三维预演"
        className="pointer-events-none absolute inset-0 h-full w-full max-w-none"
        style={{transformOrigin:"0 0",transform,opacity:opacity/100,objectFit:"fill"}} src={still} />}
      {overlay && <svg className="pointer-events-none absolute inset-0 h-full w-full">
        {motion?.spine && <circle cx={motion.spine[0]*100+"%"} cy={motion.spine[1]*100+"%"} r={4} fill="#93c5fd"/>}
        {motion?.paper && <circle cx={motion.paper[0]*100+"%"} cy={motion.paper[1]*100+"%"} r={4} fill="#fb7185"/>}
        {protectedRect && <rect x={protectedRect[0][0]*100+"%"} y={protectedRect[0][1]*100+"%"}
          width={(protectedRect[1][0]-protectedRect[0][0])*100+"%"} height={(protectedRect[1][1]-protectedRect[0][1])*100+"%"}
          fill="none" stroke="#f0abfc" strokeWidth={2}/>}
        {model && <>
          <line x1={model.grip[0]*100+"%"} y1={model.grip[1]*100+"%"} x2={model.destination[0]*100+"%"} y2={model.destination[1]*100+"%"}
            stroke="#22d3ee" strokeWidth={2} strokeDasharray="4 2"/>
          <circle cx={model.destination[0]*100+"%"} cy={model.destination[1]*100+"%"} r={4} fill="#22d3ee"/>
        </>}
        {grip && <circle cx={grip[0]*100+"%"} cy={grip[1]*100+"%"} r={5} fill="none" stroke="#2dd4bf" strokeWidth={2} />}
        {edgeA && <circle cx={edgeA[0]*100+"%"} cy={edgeA[1]*100+"%"} r={3} fill="#f59e0b" />}
        {edgeA && edgeB && <line x1={edgeA[0]*100+"%"} y1={edgeA[1]*100+"%"} x2={edgeB[0]*100+"%"} y2={edgeB[1]*100+"%"}
          stroke="#f59e0b" strokeWidth={2} />}
      </svg>}
      {!overlay && points.map(([x,y],i) => <span key={i} className="absolute rounded-full border border-white bg-teal-700 px-1 text-white pointer-events-none"
        style={{left:x*100+"%",top:y*100+"%",transform:"translate(-50%,-50%)"}}>{i+1}</span>)}
    </div>
    {overlay && transform && <div className="space-y-1">
      {!markZone && <div className="flex flex-wrap gap-1">
        {(["spine","paper"] as const).map(id=><button type="button" key={id} className={button} aria-pressed={picking===id}
          onClick={()=>{setOpacity(0);setPicking(picking===id?undefined:id);}}>
          {picking===id?"取消":motion?.[id]?"重标":"标"}{id==="spine"?"书脊固定点（蓝）":"可见纸角（红）"}
        </button>)}
        {motion && <button type="button" className={button} onClick={()=>{changeAlignment();setMotion(undefined);setPicking(undefined);}}>清除跟踪点</button>}
        {picking && <p>点击上方原图{picking==="spine"?"书脊上能重复辨认的固定特征":"区别于夹点的同一纸角"}，遮挡时请取消。</p>}
      </div>}
      <button type="button" className={button} disabled={!!picking} onClick={()=>{changeAlignment(false);setZone([]);setMarkZone(!markZone);}}>
        {markZone ? "取消保护区标注" : zone.length ? "重画保护区" : "标原图保护区"}
      </button>
      {markZone ? <p>依次点不可改区域左上、右下角 · {zone.length}/2</p> :
        <p>补拍预览会比较两图紫框内像素，不能保证模型回片保留这些像素。</p>}
      <p>请按实片依次标记指腹夹点、压页边缘两端。可将三维透明度调为 0。看不清时留空，画框边缘不能代替夹层。</p>
      <p className="text-amber-400">{!grip ? "夹点未知，仅示意" : !edgeVisible ? "压边不明，请重标或人工核对" :
        `已记录实帧标点 · 夹点 ${(100*grip[0]).toFixed(1)}%, ${(100*grip[1]).toFixed(1)}%。夹持、字形遮挡仍需看片。`}</p>
      {marks.contact && <>
        <p>{!model?"预演需从有效夹持移动至停留，才能投影。":
          !inPicture(model.destination) || !inPicture(model.grip)?"预演夹点或终点超出底片，建议重核页框和机位。":
          "青色虚线指向预演夹点的停留位置，按书页平面投影。镜头运动或纸张抬起会影响估算。"}</p>
        <label className="block"><input type="checkbox" checked={observed} disabled={!grip || !edgeVisible || !model || !inPicture(model.grip) || !inPicture(model.destination)}
          onChange={e=>{marks.invalidate();setObserved(e.target.checked);}}/> 已看清指腹夹住纸角，底片与简模压页方向一致</label>
        <ContactGoalReview projectId={marks.projectId} choices={marks.choices} real={real} mirrored={marks.mirrored} model={model}
          witnesses={witnesses} paperMark={motion?.paper} zone={protectedRect} review={review}
          onChange={next=>{marks.invalidate();setReview(next);setMessage("");}}/>
      </>}
      <label className="flex items-center gap-1"><input type="checkbox" checked={preserveThrough}
        onChange={e => {marks.invalidate();setPreserveThrough(e.target.checked);}} />记录保留意图至源片 {at.toFixed(3)} 秒所在帧（仅标注，不执行剪辑）</label>
    </div>}
    {overlay && transform && <div className="flex flex-wrap items-center gap-1">
      <button type="button" className={button} disabled={Boolean(saving || saved || markZone || picking)} onClick={() => {
        setSaving(true);
        setMessage("");
        void marks.save(source, target, at, marks.stageAspect, witnesses, preserveThrough, protectedRect, observedGrip,review,motion)
          .catch((e: unknown) => setMessage(e instanceof Error ? e.message : "保存标定失败"))
          .finally(() => setSaving(false));
      }}>{saving ? "保存中…" : saved ? "本版标定已保存" : "保存本版四角标定"}</button>
      {saved && marks.frame!==undefined && (marks.bindingIssue ? <span>{marks.bindingIssue}</span> :
        <button type="button" className={button} onClick={()=>void marks.bind?.().then(setMessage)
          .catch((e:unknown)=>setMessage(e instanceof Error ? e.message : "标定带入失败"))}>将本版标定带入末两拍</button>)}
      {message && <span role="alert">{message}</span>}
    </div>}
    {overlay && transform ? <label className="flex items-center gap-1">三维透明叠合
      <input type="range" className="min-w-0 flex-1 accent-teal-400" min={0} max={100} value={opacity}
        onChange={event => setOpacity(Number(event.currentTarget.value))} />
      {opacity}%
    </label> : points.length === 4 && <p role="alert" className="text-amber-400">四角顺序或透视不可靠，请撤销或重标。</p>}
  </>;
}
