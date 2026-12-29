import { useCallback, useEffect, useRef, useState } from "react";
import type { PreviewSeamCandidateResult } from "@shared/types/seam-continuation";
import { getDesktopClient } from "../../lib/desktop-client";
import { CompareRange, type CompareSpan } from "./CompareRange";

export function SeamSynchronizedCompare({ preview, projectId, candidateId, scope = "seam" }: { scope?: "episode" | "seam"; preview: PreviewSeamCandidateResult; projectId: string; candidateId: string }) {
  const client = getDesktopClient();
  const a = useRef<HTMLVideoElement>(null), b = useRef<HTMLVideoElement>(null);
  const [playing, setPlaying] = useState(false), [time, setTime] = useState(0), [visible, setVisible] = useState<"both" | "A" | "B">("both");
  const duration = Math.min(preview.originalDurationSec ?? 0, preview.candidateDurationSec ?? 0);
  const [span, setSpan] = useState<CompareSpan>();
  const from = span?.from ?? 0, to = span?.to ?? duration;
  const playback = useRef(0);
  const pause = useCallback(() => { playback.current++; a.current?.pause(); b.current?.pause(); setPlaying(false); }, []);
  const place = useCallback((t: number) => {
    if (a.current) a.current.currentTime = t;
    if (b.current) b.current.currentTime = t;
    setTime(t);
  }, []);
  useEffect(() => {
    if (!playing) return;
    let frame = 0;
    const sync = () => {
      if (!a.current || !b.current) return;
      const position = a.current.currentTime;
      if (Math.abs(b.current.currentTime - position) > 1 / 30) b.current.currentTime = position;
      if (to > 0 && position >= to) { pause(); place(to); return; }
      frame = requestAnimationFrame(sync);
    };
    frame = requestAnimationFrame(sync);
    return () => cancelAnimationFrame(frame);
  }, [playing, to, pause, place]);
  const seek = (next: number) => place(Math.max(from, Math.min(to, next)));
  const start = (side?: "A" | "B" | "both") => {
    if (!a.current || !b.current || !(to > from)) return;
    const stamp = ++playback.current;
    if (side) setVisible(side);
    if (side || time < from || time >= to - 0.03) place(from);
    b.current.muted = true;
    setPlaying(true);
    void Promise.all([a.current.play(), b.current.play()]).catch(() => {
      if (stamp === playback.current) pause();
    });
  };
  const toggle = () => {
    if (playing) { pause(); return; }
    start();
  };
  return <div data-testid={`seam-ab-players-${candidateId}`} className="space-y-2">
    <p>{scope === "episode" ? "整场 A/B · 两侧使用同一时间码和原版混音。" : "接缝 A/B：两侧同一局部时间码，声音锁定原接缝。"}</p>
    <div className="flex gap-2"><button type="button" onClick={toggle}>{playing ? "暂停" : "同步播放"}</button>{(["both", "A", "B"] as const).map((value) => <button key={value} type="button" aria-pressed={visible === value} onClick={() => setVisible(value)}>{value === "both" ? "同时显示" : `看 ${value}`}</button>)}</div>
    {scope === "episode" && duration > 0 && <CompareRange duration={duration} time={time} span={span}
      select={range => { pause(); setSpan(range); place(range?.from ?? 0); }} watch={start} />}
    {Math.abs((preview.originalDurationSec ?? 0) - (preview.candidateDurationSec ?? 0)) > 1 / 30 &&
      <p>两版长度不同，仅同步共同区间。其余部分需单独查看。</p>}
    <label>{scope === "episode" ? "整场时间" : "接缝局部时间"} <input aria-label="对比时间" type="range" min={from} max={to || 0.01} step={0.01} value={Math.min(time, to)} onChange={(event) => seek(Number(event.target.value))} /> {time.toFixed(2)} / {to.toFixed(2)} 秒</label>
    <div className={visible === "both" ? "grid grid-cols-2 gap-2" : "grid grid-cols-1"}>
      {preview.originalMediaPath && <video ref={a} data-testid="seam-compare-a" className={visible === "B" ? "hidden" : "w-full"} src={client.mediaUrl(projectId, preview.originalMediaPath)} preload="metadata" onTimeUpdate={(event) => { const value = event.currentTarget.currentTime; setTime(value); if (b.current && Math.abs(b.current.currentTime - value) > 0.08) b.current.currentTime = value; if (playing && to && value >= to) { pause(); place(to); } }} onEnded={pause} />}
      {preview.candidateMediaPath && <video ref={b} data-testid="seam-compare-b" className={visible === "A" ? "hidden" : "w-full"} src={client.mediaUrl(projectId, preview.candidateMediaPath)} preload="metadata" muted onVolumeChange={(event) => { if (!event.currentTarget.muted) event.currentTarget.muted = true; }} onEnded={pause} />}
    </div>
  </div>;
}
