import { useEffect, useRef, useState } from "react";
import { resolveShotTrimWindow } from "@shared/media-selection";
import type { Shot } from "@shared/types/domain";
import { computeLiveCinematicPreview } from "../editor/EditorSafeZoneOverlay";

export type StillTrial = { id: string; move: "缓推" | "缓拉" };

/** Read-only shot rehearsal. The editor remains the authority for cuts, sound and delivery. */
export function ShotStillPreview({ shot, src, trial }: { shot: Shot; src: string; trial: StillTrial | null }) {
  const image = useRef<HTMLImageElement>(null);
  const [loaded, setLoaded] = useState(false);
  const [missing, setMissing] = useState(false);
  const { activePlaybackSec } = resolveShotTrimWindow(shot);
  useEffect(() => {
    const element = image.current;
    if (!element || !trial || !loaded || missing) return;
    let start: number | undefined;
    let frame: number;
    function draw(now: number) {
      if (!element) return;
      start ??= now;
      const offset = Math.min(activePlaybackSec, (now - start) / 1000);
      const { mediaStyle } = computeLiveCinematicPreview({
        colorGrade: "none", isStillImage: true, cameraMove: trial?.move,
        offsetInShotSec: offset, shotDurationSec: activePlaybackSec,
      });
      element.style.transform = mediaStyle.transform ?? "";
      if (offset < activePlaybackSec) frame = requestAnimationFrame(draw);
    }
    frame = requestAnimationFrame(draw);
    return () => {
      cancelAnimationFrame(frame);
      element.style.transform = "";
    };
  }, [activePlaybackSec, loaded, missing, trial]);

  if (missing) return <p role="alert" className="text-xs px-3">图片无法读取，请检查原文件或导入新候选。</p>;
  return (
    <img ref={image} src={src} alt={shot.title} onLoad={() => setLoaded(true)} onError={() => setMissing(true)}
      className="w-full h-full object-cover" data-testid="shot-still-preview"
      data-trial={trial?.move} data-take-id={trial?.id} />
  );
}
