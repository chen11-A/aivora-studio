import { Aperture } from "lucide-react";
import type { AspectRatio } from "@shared/types/domain";
import type { ShotSpatialBlocking } from "@shared/types/spatial-stage";
import {
  CINE_LENS_PRESETS_MM,
  equivFocalMmToFovDeg,
  fovDegToEquivFocalMm,
} from "@shared/spatial-lens";

type Props = {
  blocking: ShotSpatialBlocking;
  activeEdge: "start" | "end";
  aspectRatio: AspectRatio;
  onChangeBlocking: (next: ShotSpatialBlocking) => void;
};

/** 35mm 等效焦段显示与 24/35/50/85mm 一键换镜（审计 P1）。 */
export function SpatialLensControl({ blocking, activeEdge, aspectRatio, onChangeBlocking }: Props) {
  const pose = activeEdge === "start" ? blocking.cameraStart : blocking.cameraEnd;
  const focal = fovDegToEquivFocalMm(pose.fovDeg, aspectRatio);

  function applyFocal(mm: number) {
    const fovDeg = equivFocalMmToFovDeg(mm, aspectRatio);
    onChangeBlocking(
      activeEdge === "start"
        ? { ...blocking, cameraStart: { ...blocking.cameraStart, fovDeg } }
        : { ...blocking, cameraEnd: { ...blocking.cameraEnd, fovDeg } },
    );
  }

  return (
    <div className="flex items-center gap-1.5" data-testid="spatial-lens-control">
      <Aperture className="w-3.5 h-3.5 text-[var(--accent-primary-text)] shrink-0" />
      <span className="text-[var(--text-muted)] shrink-0">
        {activeEdge === "start" ? "起镜" : "收镜"}焦段
      </span>
      <span
        data-testid="spatial-lens-focal-readout"
        className="tabular-nums text-[10px] text-[var(--text-primary)] w-12 shrink-0"
        title={`垂直视场角 ${pose.fovDeg.toFixed(1)}°（全画幅 35mm 等效）`}
      >
        ≈{Math.round(focal)}mm
      </span>
      <div className="flex gap-1 flex-1 justify-end">
        {CINE_LENS_PRESETS_MM.map((mm) => {
          const active = Math.abs(focal - mm) < 1.5;
          return (
            <button
              key={mm}
              type="button"
              data-testid={`spatial-lens-${mm}`}
              onClick={() => applyFocal(mm)}
              className={`aivora-pressable h-5 px-1.5 rounded border text-[10px] cursor-pointer ${
                active
                  ? "bg-[var(--accent-primary-soft)] border-[var(--accent-primary)] text-[var(--text-primary)]"
                  : "bg-[var(--bg-inset)] border-[var(--border-subtle)] text-[var(--text-secondary)]"
              }`}
            >
              {mm}
            </button>
          );
        })}
      </div>
    </div>
  );
}
