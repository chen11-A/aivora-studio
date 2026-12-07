import { useEffect, useState, type RefObject } from "react";
import { Film, Scissors } from "lucide-react";
import { resolveShotTrimWindow } from "@shared/media-selection";
import type { Shot } from "@shared/types/domain";

/**
 * F11 Unified Trim Playback:
 * Plays the shot's adopted `[trimInSec, trimOutSec]` interval by default so preview matches export.
 * Provides a separate 「看原素材」 toggle to inspect the full untrimmed source media independently.
 */
export function TrimmedShotVideo({
  shot,
  takeId,
  src,
  speechSrc,
  videoRef,
}: {
  shot: Shot;
  takeId?: string;
  src: string;
  speechSrc?: string | null;
  videoRef: RefObject<HTMLVideoElement | null>;
}) {
  const [rawMode, setRawMode] = useState(false);
  const win = resolveShotTrimWindow(shot);
  const hasTrim = win.trimInSec > 0.01 || win.trimOutSec > win.trimInSec + 0.01;
  const muteClipNativeAudio = !rawMode && shot.nativeAudioEnabled === false;

  useEffect(() => {
    setRawMode(false);
  }, [shot.id, takeId]);

  useEffect(() => {
    const el = videoRef.current;
    if (!el || rawMode) return;
    const seekToIn = () => {
      if (el.currentTime < win.trimInSec || (win.trimOutSec > 0 && el.currentTime >= win.trimOutSec)) {
        el.currentTime = win.trimInSec;
      }
    };
    const onTimeUpdate = () => {
      const endBound = win.trimOutSec > win.trimInSec ? win.trimOutSec : win.trimInSec + win.effectiveDurationSec;
      if (el.currentTime >= endBound - 0.03) {
        el.pause();
        el.currentTime = win.trimInSec;
      }
    };
    el.addEventListener("loadedmetadata", seekToIn);
    el.addEventListener("play", seekToIn);
    el.addEventListener("timeupdate", onTimeUpdate);
    return () => {
      el.removeEventListener("loadedmetadata", seekToIn);
      el.removeEventListener("play", seekToIn);
      el.removeEventListener("timeupdate", onTimeUpdate);
    };
  }, [videoRef, rawMode, win.trimInSec, win.trimOutSec, win.effectiveDurationSec]);

  useEffect(() => {
    const vid = videoRef.current;
    if (!vid || !muteClipNativeAudio || !speechSrc) return;
    const audio = new Audio(speechSrc);
    const syncPlay = () => {
      const rel = Math.max(0, vid.currentTime - win.trimInSec);
      audio.currentTime = rel;
      void audio.play().catch(() => undefined);
    };
    const syncPause = () => {
      audio.pause();
    };
    vid.addEventListener("play", syncPlay);
    vid.addEventListener("pause", syncPause);
    vid.addEventListener("ended", syncPause);
    return () => {
      audio.pause();
      vid.removeEventListener("play", syncPlay);
      vid.removeEventListener("pause", syncPause);
      vid.removeEventListener("ended", syncPause);
    };
  }, [videoRef, muteClipNativeAudio, speechSrc, win.trimInSec]);

  return (
    <div className="relative w-full h-full">
      <video
        ref={videoRef}
        key={takeId}
        src={src}
        muted={muteClipNativeAudio}
        controls
        playsInline
        className="w-full h-full object-contain bg-black aivora-frame-fade"
      />
      <div className="absolute top-2 right-2 flex items-center gap-1.5 z-10">
        {muteClipNativeAudio && speechSrc && (
          <span className="px-1.5 py-1 rounded-md bg-[var(--bg-overlay-chip)] text-[10px] text-[#34d399]">
            已静音画面·播保留原声
          </span>
        )}
        <button
          type="button"
          data-testid="toggle-raw-source-preview"
          onClick={() => setRawMode((v) => !v)}
          className="px-2 py-1 rounded-md bg-[var(--bg-overlay-chip)] text-[11px] text-white/95 hover:bg-black/80 inline-flex items-center gap-1 cursor-pointer"
          title={rawMode ? "切回默认播采用裁切区间" : "查看完整未裁切原素材"}
        >
          {rawMode ? <Scissors className="w-3 h-3" /> : <Film className="w-3 h-3" />}
          <span>{rawMode ? "切回采用区间" : "看原素材"}</span>
        </button>
        {!rawMode && hasTrim && (
          <span className="px-1.5 py-1 rounded-md bg-[var(--bg-overlay-chip)] text-[10px] text-[#34d399] tabular-nums">
            采用 {win.trimInSec.toFixed(1)}s~{(win.trimOutSec || win.effectiveDurationSec).toFixed(1)}s
          </span>
        )}
      </div>
    </div>
  );
}
