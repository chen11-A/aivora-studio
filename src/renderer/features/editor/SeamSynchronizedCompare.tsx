import { useEffect, useRef, useState } from "react";
import type { PreviewSeamCandidateResult } from "@shared/types/seam-continuation";
import { getDesktopClient } from "../../lib/desktop-client";

export function SeamSynchronizedCompare({ preview, projectId, candidateId }: { preview: PreviewSeamCandidateResult; projectId: string; candidateId: string }) {
  const client = getDesktopClient();
  const a = useRef<HTMLVideoElement>(null), b = useRef<HTMLVideoElement>(null);
  const [playing, setPlaying] = useState(false), [time, setTime] = useState(0), [visible, setVisible] = useState<"both" | "A" | "B">("both");
  const duration = Math.min(preview.originalDurationSec ?? 0, preview.candidateDurationSec ?? 0);
  useEffect(() => {
    if (!playing) return;
    let frame = 0;
    const sync = () => {
      if (!a.current || !b.current) return;
      const position = a.current.currentTime;
      if (Math.abs(b.current.currentTime - position) > 1 / 30) b.current.currentTime = position;
      if (duration > 0 && position >= duration) { a.current.pause(); b.current.pause(); setPlaying(false); return; }
      frame = requestAnimationFrame(sync);
    };
    frame = requestAnimationFrame(sync);
    return () => cancelAnimationFrame(frame);
  }, [playing, duration]);
  const seek = (next: number) => { const safe = Math.max(0, Math.min(duration, next)); if (a.current) a.current.currentTime = safe; if (b.current) b.current.currentTime = safe; setTime(safe); };
  const pause = () => { a.current?.pause(); b.current?.pause(); setPlaying(false); };
  const toggle = () => {
    if (playing) { pause(); return; }
    if (time >= duration - 0.03) seek(0);
    if (b.current) b.current.muted = true;
    setPlaying(true); void a.current?.play().catch(pause); void b.current?.play().catch(pause);
  };
  return <div data-testid={`seam-ab-players-${candidateId}`} className="space-y-2">
    <p>{preview.scope === "episode" ? "整场 A/B：两侧同一时间码，声音锁定原版整场混音。" : "接缝 A/B：两侧同一局部时间码，声音锁定原接缝。"}</p>
    {preview.candidateSubtitleTrackPaused && <p role="status">至少一侧画面与整集 SRT 未绑定：本次 A/B 两侧均不烧录字幕，原整集 SRT 与按镜字幕均保留；采用后须逐项核对字幕。</p>}
    <div className="flex gap-2"><button type="button" onClick={toggle}>{playing ? "暂停" : "同步播放"}</button>{(["both", "A", "B"] as const).map((value) => <button key={value} type="button" aria-pressed={visible === value} onClick={() => setVisible(value)}>{value === "both" ? "同时显示" : `看 ${value}`}</button>)}</div>
    <label>{preview.scope === "episode" ? "项目时间" : "接缝局部时间"} <input aria-label="对比时间" type="range" min={0} max={duration || 0.01} step={0.01} value={Math.min(time, duration)} onChange={(event) => seek(Number(event.target.value))} /> {time.toFixed(2)} / {duration.toFixed(2)} 秒</label>
    <div className="grid grid-cols-2 gap-2">
      {preview.originalMediaPath && <video ref={a} data-testid="seam-compare-a" className={visible === "B" ? "hidden" : "w-full"} src={client.mediaUrl(projectId, preview.originalMediaPath)} preload="metadata" onTimeUpdate={(event) => { const value = event.currentTarget.currentTime; setTime(value); if (b.current && Math.abs(b.current.currentTime - value) > 0.08) b.current.currentTime = value; if (duration && value >= duration) pause(); }} onEnded={pause} />}
      {preview.candidateMediaPath && <video ref={b} data-testid="seam-compare-b" className={visible === "A" ? "hidden" : "w-full"} src={client.mediaUrl(projectId, preview.candidateMediaPath)} preload="metadata" muted onVolumeChange={(event) => { if (!event.currentTarget.muted) event.currentTarget.muted = true; }} onEnded={pause} />}
    </div>
  </div>;
}
