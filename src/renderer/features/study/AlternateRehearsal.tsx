import { useEffect, useMemo, useState } from "react";
import { previewTimelineSnapshotKey } from "@shared/preview-timeline";
import type { ProjectWorkspace, Shot } from "@shared/types/domain";
import { getDesktopClient } from "../../lib/desktop-client";
import { studioSessionToken, useStudioStore } from "../../store/useStudioStore";
import { TimelinePreviewFrame } from "../editor/TimelinePreviewFrame";
import { useTimelinePlayback } from "../editor/useTimelinePlayback";
import { isDetailFrame, rehearsalChoices, rehearsalSources, singleShotRehearsal } from "./alternate-rehearsal";
import type { Purpose } from "./techniques";

type Props = { ws: ProjectWorkspace; shot: Shot; purpose: Purpose };
type Plan = ReturnType<typeof singleShotRehearsal>;
const seconds = (t: number) => t.toFixed(2) + " 秒";
const button = "btn-secondary text-xs";
const versions = { A: "先看全幅，再切局部", B: "先看局部，再交代全幅" } as const;

export function AlternateRehearsal({ ws, shot, purpose }: Props) {
  const session = useStudioStore(studioSessionToken);
  const key = useMemo(() => previewTimelineSnapshotKey(ws, shot.episodeId), [ws, shot.episodeId]);
  const current = ws.shots.find(s => s.id === shot.id && s.episodeId === shot.episodeId);
  if (!current || ws.readOnlyReason || ws.archiveRescue) {
    return <p>请在正常打开的本剧副本中选择要试排的镜头。</p>;
  }
  return <LocalTrial key={JSON.stringify([session, ws.dirPath, key, shot.id, purpose])}
    ws={ws} shot={current} purpose={purpose} />;
}

function LocalTrial({ ws, shot, purpose }: Props) {
  const [allowed, setAllowed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  let sources: ReturnType<typeof rehearsalSources>;
  try {
    sources = rehearsalSources(ws, shot);
  } catch (error) {
    return <p role="status">{error instanceof Error ? error.message : "选版信息无法核实。"}</p>;
  }
  return <section className="space-y-2 rounded border p-2" data-testid="alternate-rehearsal">
    <strong>本机试排 · 全幅与局部的先后</strong>
    <p>{shot.title} · {sources.visual.kind === "image" ? "静帧" : "视频"} V{sources.visual.versionNumber}
      {" · "}{sources.sound}。{sources.notice}</p>
    <p>只比较本镜构图。两版共用画面来源、时长与声音，切换时保留播放位置。
      不含邻镜、转场、配乐、音效和成片字幕。请另在剪辑页核对最终混音。</p>
    <label className="block"><input type="checkbox" checked={allowed}
      onChange={event => setAllowed(event.target.checked)} /> 我有权在本机用上述本剧素材试排</label>
    {!allowed ? <p>确认后才读取预演。取消勾选即关闭，不外发、不写回作品。</p> :
      <LoadTrial key={attempt} ws={ws} shot={shot} purpose={purpose} retry={() => setAttempt(n => n + 1)} />}
  </section>;
}

function LoadTrial({ ws, shot, purpose, retry }: Props & { retry: () => void }) {
  const [plan, setPlan] = useState<Plan>();
  const [error, setError] = useState("");
  // LocalTrial is keyed by project session and timeline snapshot. Read without flushing pending edits.
  const [request] = useState(() => ({ ws, shot, session: studioSessionToken() }));
  useEffect(() => {
    let disposed = false;
    async function load() {
      try {
        const { ws, shot, session } = request;
        const reply = await getDesktopClient().getEpisodePreviewTimeline({
          projectId: ws.project.id, episodeId: shot.episodeId,
        });
        if (disposed || session !== studioSessionToken()) return;
        if (!reply.ok) throw new Error(reply.message);
        setPlan(singleShotRehearsal(ws, shot, reply.timeline));
      } catch (e) {
        if (!disposed) setError(e instanceof Error ? e.message : "无法读取时间轴。");
      }
    }
    void load();
    return () => { disposed = true; };
  }, [request]);
  if (error) return <p role="alert">{error} <button className={button} type="button" onClick={retry}>重读</button></p>;
  if (!plan) return <p role="status">正在核对已保存的选版、声音与裁点…</p>;
  return <TrialMonitor ws={ws} plan={plan} purpose={purpose} onFailure={setError} />;
}

function TrialMonitor({ ws, purpose, plan, onFailure }: {
  ws: ProjectWorkspace; purpose: Purpose; plan: Plan; onFailure: (reason: string) => void;
}) {
  const { clip, window: win, start, duration, pivot } = plan;
  const player = useTimelinePlayback(ws.shots, clip);
  const choice = rehearsalChoices[purpose];
  const [version, setVersion] = useState<"A" | "B">("A");
  const [cut, setCut] = useState(pivot ?? duration / 2);
  const [x, setX] = useState(choice.x);
  const [y, setY] = useState(choice.y);
  const [zoom, setZoom] = useState(1.6);
  const t = player.playheadSec;
  const detail = isDetailFrame(version, t, cut);
  const portrait = ws.project.aspectRatio === "9:16";
  const playFromStart = (v: "A" | "B") => {
    setVersion(v);
    player.playSeamWindow(duration / 2, 0, duration / 2);
  };
  return <div className="space-y-2">
    <p>{purpose === "sound" && plan.sources.silent ? "当前静音，只能核对构图。请先在剪辑页确认声源再判断声音时点。" : choice.cue}
      手动调整局部位置，不改变演员动作。</p>
    <div className="flex flex-wrap gap-1" role="group" aria-label="在当前时刻切换构图">
      {(["A", "B"] as const).map(v =>
        <button key={v} type="button" data-testid={"trial-switch-" + v} aria-pressed={version === v}
          className={version === v ? "btn-primary text-xs" : button}
          onClick={() => setVersion(v)}>{v} · {versions[v]}</button>)}
    </div>
    <div className="flex justify-center bg-black">
      <div className="relative overflow-hidden text-white" style={{
        aspectRatio: portrait ? "9 / 16" : "16 / 9",
        width: portrait ? "min(100%, 22vh, 210px)" : "min(100%, 64vh, 620px)",
      }}>
        {/* Keep one mounted media transport across cuts and manual A/B flips. */}
        <div data-testid="trial-crop" data-framing={detail ? "detail" : "full"}
          className="absolute inset-0 flex items-center justify-center"
          style={{ transform: detail ? "scale(" + zoom + ")" : "none", transformOrigin: x + "% " + y + "%" }}
          onErrorCapture={event => {
            const audio = event.target instanceof HTMLAudioElement;
            onFailure(audio ? "配音或保留原声加载失败，试排已停止。" : "画面加载失败，试排已停止。请核对原文件。");
          }}>
          <TimelinePreviewFrame workspace={ws} playback={player} fallback={<p>本镜画面无法读取。</p>} />
        </div>
      </div>
    </div>
    <p className="tabular-nums">{version} · {detail ? "局部" : "全幅"} · 镜内 {seconds(t)} / {seconds(duration)}
      {" · "}本集 {seconds(start + t)}
      {plan.sources.visual.kind === "video" && (player.inFreezeTail ? " · 末帧定格" : " · 源片 " + seconds(player.sourceVideoTimeSec))}</p>
    <input type="range" className="w-full" aria-label="镜内定位" min={0} max={duration} step="any" value={t}
      onChange={event => { player.pause(); player.seekToTime(event.target.valueAsNumber, "instant"); }} />
    <div className="flex flex-wrap gap-1">
      <button type="button" className={button} onClick={player.togglePlay}>
        {player.playing ? "暂停" : t >= duration - 0.05 ? "重播" : t ? "继续" : "播放"}</button>
      {(["A", "B"] as const).map(v =>
        <button key={v} type="button" className={button} data-testid={"trial-start-" + v}
          onClick={() => playFromStart(v)}>从头看 {v}</button>)}
    </div>
    <label className="block">两版切点 · 镜内 {seconds(cut)}，本集 {seconds(start + cut)}
      <input type="range" aria-label="切点" className="w-full" min={duration * 0.1} max={duration * 0.9} step="any"
        value={cut} onChange={event => setCut(event.target.valueAsNumber)} /></label>
    {pivot != null && <button className={button} type="button" onClick={() => setCut(pivot)}>
      对齐附近字幕出点 {seconds(pivot)}</button>}
    <div className="flex flex-wrap gap-2">
      <label>左右 {x}% <input type="range" min={0} max={100} value={x} onChange={e => setX(e.target.valueAsNumber)} /></label>
      <label>上下 {y}% <input type="range" min={0} max={100} value={y} onChange={e => setY(e.target.valueAsNumber)} /></label>
      <label>局部放大 {zoom.toFixed(1)} 倍 <input type="range" min={1.2} max={2.4} step={0.1}
        value={zoom} onChange={e => setZoom(e.target.valueAsNumber)} /></label>
    </div>
    <p>素材 {seconds(win.trimInSec)} 至 {seconds(win.trimOutSec)} · {win.playbackRate} 倍 · 定格 {seconds(win.freezeTailSec)}。
      本次调整仅供试看，关闭即清除。</p>
  </div>;
}
