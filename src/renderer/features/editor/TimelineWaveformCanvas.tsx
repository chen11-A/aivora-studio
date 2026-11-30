import { memo, useEffect, useRef, useState } from "react";
import { getDesktopClient } from "../../lib/desktop-client";

const waveformCache = new Map<string, { peaks: number[]; durationSec: number }>();

/**
 * Renders a lightweight, real FFmpeg-sampled audio peak waveform inside a Dialogue or BGM
 * timeline clip block, respecting `offsetSec` & `spanSec` for exact visual beat alignment.
 */
export const TimelineWaveformCanvas = memo(function TimelineWaveformCanvas(props: {
  projectId: string;
  mediaPath: string | null | undefined;
  widthPx: number;
  heightPx?: number;
  offsetSec?: number;
  spanSec?: number;
  color: string;
}) {
  const { projectId, mediaPath, widthPx, heightPx = 24, offsetSec = 0, spanSec, color } = props;
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [data, setData] = useState<{ peaks: number[]; durationSec: number } | null>(() =>
    mediaPath ? (waveformCache.get(`${projectId}::${mediaPath}`) ?? null) : null,
  );

  useEffect(() => {
    if (!projectId || !mediaPath) {
      setData(null);
      return;
    }
    const key = `${projectId}::${mediaPath}`;
    const hit = waveformCache.get(key);
    if (hit) {
      setData(hit);
      return;
    }
    let cancelled = false;
    void getDesktopClient()
      .getAudioWaveformPeaks({ projectId, mediaPath, bins: 120 })
      .then((res) => {
        if (cancelled || !res.ok || res.peaks.length === 0) return;
        const entry = { peaks: res.peaks, durationSec: res.durationSec };
        waveformCache.set(key, entry);
        setData(entry);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [projectId, mediaPath]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !data || data.peaks.length === 0) return;
    const w = Math.max(24, Math.floor(widthPx));
    const h = Math.max(14, Math.floor(heightPx));
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, w, h);

    const { peaks, durationSec } = data;
    const barCount = Math.max(8, Math.min(120, Math.floor(w / 4)));
    const barWidth = Math.max(1.5, w / barCount - 1.5);
    const totalDur = durationSec > 0.1 ? durationSec : (spanSec ?? 1);
    const visSpan = spanSec && spanSec > 0.1 ? spanSec : totalDur;

    ctx.fillStyle = color;
    for (let i = 0; i < barCount; i += 1) {
      const tSec = (offsetSec + (i / barCount) * visSpan) % totalDur;
      const binIdx = Math.min(peaks.length - 1, Math.max(0, Math.floor((tSec / totalDur) * peaks.length)));
      const amp = Math.max(0.08, peaks[binIdx] ?? 0);
      const barH = Math.max(2, amp * (h - 4));
      const x = (i / barCount) * w;
      const y = (h - barH) / 2;
      ctx.fillRect(x, y, barWidth, barH);
    }
  }, [data, widthPx, heightPx, offsetSec, spanSec, color]);

  if (!data || data.peaks.length === 0) return null;

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      data-testid="timeline-waveform-canvas"
      className="pointer-events-none absolute inset-0 w-full h-full opacity-35"
    />
  );
});
