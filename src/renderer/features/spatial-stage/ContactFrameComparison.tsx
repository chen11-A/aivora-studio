import { useCallback, useEffect, useRef, useState } from "react";
import { resolveActiveVisualTake, resolveShotTrimWindow } from "@shared/media-selection";
import type { ProjectWorkspace, Shot } from "@shared/types/domain";
import { getDesktopClient } from "../../lib/desktop-client";

type Point = [number, number];
type Props = {
  workspace: ProjectWorkspace;
  shot: Shot;
  time: number;
  playing: boolean;
  mirrored: boolean;
  capture: () => HTMLCanvasElement | null;
};
const button = "rounded bg-[var(--bg-hover)] px-2 py-1 disabled:opacity-40 hover:text-teal-400";
const corners = ["左上", "右上", "右下", "左下"];

function validPage(points: Point[]) {
  if (points.length !== 4) return false;
  return points.every(([x, y], i) => {
    const [u, v] = points[(i + 1) % 4]!;
    const [s, t] = points[(i + 2) % 4]!;
    return (u - x) * (t - y) - (v - y) * (s - x) > 0.001;
  });
}

// Solve the eight coefficients in normalized coordinates. A horizon crossing the
// captured image would flip part of the hand behind the viewer, so reject it.
function pageProjection(from: Point[], to: Point[], w: number, h: number): string | null {
  if (!validPage(from) || !validPage(to) || !w || !h) return null;
  const rows = from.flatMap(([x,y], i) => {
    const [u,v] = to[i]!;
    return [[x,y,1,0,0,0,-u*x,-u*y,u], [0,0,0,x,y,1,-v*x,-v*y,v]];
  });
  for (let j = 0; j < 8; j++) {
    let pivot = j;
    for (let r = j + 1; r < 8; r++) {
      if (Math.abs(rows[r]![j]!) > Math.abs(rows[pivot]![j]!)) pivot = r;
    }
    const divisor = rows[pivot]![j]!;
    if (Math.abs(divisor) < 1e-8) return null;
    [rows[j], rows[pivot]] = [rows[pivot]!, rows[j]!];
    const unit = rows[j]!.map(n => n / divisor);
    rows[j] = unit;
    rows.forEach((row, r) => {
      if (r !== j) rows[r] = row.map((n, k) => n - row[j]! * unit[k]!);
    });
  }
  const [a,b,c,d,e,f,g,i] = rows.map(row => row[8]!) as [number,number,number,number,number,number,number,number];
  if (Math.min(1+g, 1+i, 1+g+i) < 0.02) return null;
  const matrix = [a,d*h/w,0,g/w, b*w/h,e,0,i/h, 0,0,1,0, c*w,f*h,0,1];
  return matrix.every(Number.isFinite) ? "matrix3d(" + matrix.join(",") + ")" : null;
}

export function ContactFrameComparison(props: Props) {
  const { workspace, shot, mirrored } = props;
  const [choice, setChoice] = useState("");
  const versions = workspace.takes.filter(t => t.shotId === shot.id && t.kind === "video" && !t.rejected && !!t.mediaSha256);
  const active = resolveActiveVisualTake(shot, workspace.takes);
  const take = versions.find(t => t.id === (choice || active?.id));
  if (!versions.length) return <p>真实帧对照需要本镜带文件摘要的可用视频。</p>;
  const key = JSON.stringify([workspace.project.id, shot.id, take?.id, take?.mediaSha256, take?.mediaPath,
    resolveShotTrimWindow(shot), shot.reframe, mirrored, shot.performanceSheet, shot.visualPrompt, shot.negativePrompt]);
  return <>
    <label>对照底片（仅本地，不改变采用版本）
      <select aria-label="对照底片" className="ml-2 bg-[var(--bg-inset)]" value={take?.id ?? ""}
        onChange={e => setChoice(e.target.value)}>
        <option value="" disabled>请选择本镜视频</option>
        {versions.map(t => <option key={t.id} value={t.id}>v{t.versionNumber} · {t.isSelected ? "当前" : "候选"}</option>)}
      </select>
    </label>
    {take?.mediaSha256 && <FrameSession key={key} {...props} path={take.mediaPath} hash={take.mediaSha256} />}
  </>;
}

function FrameSession({ workspace, shot, time, playing, mirrored, capture, path, hash }: Props & { path: string; hash: string }) {
  const [still, setStill] = useState<{ url: string; time: number } | null>(null);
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
      setStill({ url: copy.toDataURL(), time });
    } catch {
      setError("无法读取当前三维帧，请检查 WebGL 后重试。");
    }
  }
  return <section className="my-2 space-y-1 rounded-md border border-[var(--border-subtle)] p-2">
    <button type="button" className={button} aria-expanded={Boolean(active)}
      onClick={() => active ? setStill(null) : snapshot()}>
      {active ? "收起并清除标定" : "暂停并对照本镜真实帧"}
    </button>
    {error && <p role="alert">{error}</p>}
    {active && still && <LocalClip projectId={workspace.project.id} path={path} hash={hash}
      still={still.url} time={still.time} trim={trim} />}
  </section>;
}

type ClipProps = {
  projectId: string;
  path: string;
  hash: string;
  still: string;
  time: number;
  trim: ReturnType<typeof resolveShotTrimWindow>;
};

function LocalClip({ projectId, path, hash, still, time, trim }: ClipProps) {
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
  return <FramePicker url={url} still={still} time={time} trim={trim} />;
}

function FramePicker({ url, still, time, trim }: Pick<ClipProps,"still"|"time"|"trim"> & { url: string }) {
  const video = useRef<HTMLVideoElement>(null);
  const [duration, setDuration] = useState(0);
  const [error, setError] = useState("");
  const [target, setTarget] = useState<number | null>(null);
  const [frame, setFrame] = useState<{ url: string; at: number } | null>(null);
  const start = trim.trimInSec;
  const end = Math.min(duration, trim.trimOutSec);
  const last = Math.max(start, end - 0.001);
  const mapped = start + time * trim.playbackRate;
  const at = Math.max(start, Math.min(last, target ?? mapped));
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
      setFrame({url:image.toDataURL("image/jpeg",0.96),at});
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
        onChange={event => setTarget(Number(event.currentTarget.value))} />
      <button type="button" className={button} onClick={() => setTarget(null)}>跟随预演</button>
    </div>
    {frame && frame.at === at
      ? <Calibration key={at} real={frame.url} still={still} />
      : <p>正在定位视频帧…</p>}
    <p className="text-[var(--text-muted)]">仅对照本次打开的源片快照与三维示意。换帧、换版或收起会清除标定。平面叠合不能证明手指接触、遮挡或最终成片效果，不保存、不导出、不发送。</p>
  </>;
}

function Calibration({ real, still }: { real: string; still: string }) {
  const [source, setSource] = useState<Point[]>([]);
  const [target, setTarget] = useState<Point[]>([]);
  const [opacity, setOpacity] = useState(45);
  const [size, setSize] = useState<[number,number]>([0,0]);
  const panel = useRef<HTMLDivElement>(null);
  const pickingReal = !validPage(target);
  const pickingScene = !pickingReal && !validPage(source);
  const points = pickingScene ? source : target;
  const setPoints = pickingScene ? setSource : setTarget;
  const overlay = !pickingReal && !pickingScene;
  const transform = pageProjection(source,target,...size);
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
      <button type="button" className={button} disabled={!target.length}
        onClick={() => source.length ? setSource(source.slice(0,-1)) : setTarget(target.slice(0,-1))}>撤销</button>
      <button type="button" className={button} onClick={() => { setSource([]); setTarget([]); }}>重标</button>
    </div>
    {!overlay && <p>在两幅图中依次点同一页的左上、右上、右下、左下角。书页弯曲或缺角时请换帧。</p>}
    <div ref={panel} className={"relative isolate overflow-hidden rounded bg-black " + (overlay ? "" : "cursor-crosshair")}
      onClick={event => {
        if (overlay || points.length >= 4) return;
        const rect = event.currentTarget.getBoundingClientRect();
        if (!rect.width || !rect.height) return;
        setPoints([...points, [(event.clientX-rect.left)/rect.width,(event.clientY-rect.top)/rect.height]]);
      }}>
      <img key={pickingScene ? "scene" : "frame"} draggable={false} className="block w-full select-none" src={pickingScene ? still : real}
        alt={pickingScene ? "三维预演书页标定" : "本镜选版源片书页标定"} />
      {overlay && transform && <img draggable={false} alt="按书页四角配准的三维预演"
        className="pointer-events-none absolute inset-0 h-full w-full max-w-none"
        style={{transformOrigin:"0 0",transform,opacity:opacity/100,objectFit:"fill"}} src={still} />}
      {!overlay && points.map(([x,y],i) => <span key={i} className="absolute rounded-full border border-white bg-teal-700 px-1 text-white pointer-events-none"
        style={{left:x*100+"%",top:y*100+"%",transform:"translate(-50%,-50%)"}}>{i+1}</span>)}
    </div>
    {overlay && transform ? <label className="flex items-center gap-1">三维透明叠合
      <input type="range" className="min-w-0 flex-1 accent-teal-400" min={0} max={100} value={opacity}
        onChange={event => setOpacity(Number(event.currentTarget.value))} />
      {opacity}%
    </label> : points.length === 4 && <p role="alert" className="text-amber-400">四角顺序或透视不可靠，请撤销或重标。</p>}
  </>;
}
