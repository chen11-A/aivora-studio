import { AlertTriangle, CheckCircle2, Clapperboard, Film, Image as ImageIcon } from "lucide-react";
import {
  evaluateShotVisualStatus,
  isVideoMediaPath,
  resolvePreviewVisualTake,
  resolveShotTrimWindow,
} from "@shared/media-selection";
import type { Asset, Shot, Take } from "@shared/types/domain";
import type { PreGenQcIssue } from "@shared/types/v22-workbench";

export function StoryboardGridView(props: {
  shots: Shot[];
  takes: Take[];
  assets: Asset[];
  visualContext?: { projectId: string; visualSpecs: import("@shared/types/visual-spec").VisualSpecVersion[] };
  activeShotId: string | null;
  isPortrait: boolean;
  preGenIssues: PreGenQcIssue[];
  resolveSrc: (mediaPath: string | null | undefined) => string | null;
  onPickShot: (shotId: string) => void;
}) {
  const { shots, takes, assets, visualContext, activeShotId, isPortrait, preGenIssues, resolveSrc, onPickShot } = props;
  const issueCountByShotId = new Map<string, number>();
  for (const iss of preGenIssues) {
    issueCountByShotId.set(iss.shotId, (issueCountByShotId.get(iss.shotId) ?? 0) + 1);
  }

  return (
    <div data-testid="storyboard-grid-view" className="panel-scroll flex-1 p-5">
      <div
        className={`grid gap-4 ${
          isPortrait
            ? "grid-cols-2 md:grid-cols-3 xl:grid-cols-4"
            : "grid-cols-1 md:grid-cols-2 xl:grid-cols-3"
        }`}
      >
        {shots.map((shot, idx) => {
          const take = resolvePreviewVisualTake(shot, takes);
          const src = resolveSrc(take?.mediaPath);
          const isVideo = isVideoMediaPath(take?.mediaPath);
          const status = evaluateShotVisualStatus(shot, takes, assets, visualContext);
          const trim = resolveShotTrimWindow(shot);
          const active = shot.id === activeShotId;
          const warnCount = issueCountByShotId.get(shot.id) ?? 0;

          return (
            <button
              key={shot.id}
              type="button"
              data-testid={`grid-shot-card-${idx}`}
              onClick={() => onPickShot(shot.id)}
              className={`aivora-card group text-left rounded-xl overflow-hidden flex flex-col cursor-pointer transition-all ${
                active ? "border-[var(--accent-primary)] ring-1 ring-[var(--ring-focus)]" : ""
              }`}
            >
              <div
                className={`relative w-full bg-[var(--bg-inset)] overflow-hidden flex items-center justify-center ${
                  isPortrait ? "aspect-[9/16] max-h-[260px]" : "aspect-video"
                }`}
              >
                {src && isVideo ? (
                  <video src={src} muted playsInline className="w-full h-full object-cover" />
                ) : src ? (
                  <img src={src} alt={shot.title} className="w-full h-full object-cover" />
                ) : (
                  <ImageIcon className="w-6 h-6 text-[var(--text-muted)]" />
                )}
                <div className="absolute top-2 left-2 flex items-center gap-1">
                  <span className="px-1.5 py-0.5 rounded bg-black/70 text-white text-[10px] font-semibold tabular-nums">
                    镜 {String(idx + 1).padStart(2, "0")}
                  </span>
                  <span className="px-1.5 py-0.5 rounded bg-black/70 text-white/90 text-[10px] tabular-nums">
                    {trim.effectiveDurationSec}s
                  </span>
                </div>
                <div className="absolute top-2 right-2 flex items-center gap-1">
                  {isVideo && (
                    <span className="px-1.5 py-0.5 rounded bg-black/70 text-sky-300 text-[10px] inline-flex items-center gap-0.5">
                      <Film className="w-2.5 h-2.5" /> 视频
                    </span>
                  )}
                  {status.state === "ready" ? (
                    <span className="px-1.5 py-0.5 rounded bg-emerald-600/90 text-white text-[10px] inline-flex items-center gap-0.5">
                      <CheckCircle2 className="w-2.5 h-2.5" /> {status.label}
                    </span>
                  ) : (
                    <span className="px-1.5 py-0.5 rounded bg-amber-600/90 text-white text-[10px]">
                      {status.label}
                    </span>
                  )}
                </div>
              </div>

              <div className="p-3 flex flex-col gap-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[12px] font-semibold text-[var(--text-primary)] truncate">
                    {shot.title}
                  </span>
                  <span className="text-[10px] text-[var(--text-muted)] shrink-0">
                    {shot.scale} · {shot.cameraMove}
                  </span>
                </div>
                <p className="text-[11px] text-[var(--text-secondary)] line-clamp-2 min-h-[30px]">
                  {shot.visualPrompt.trim() || "暂无画面描述"}
                </p>
                <div className="flex items-center justify-between gap-1.5 pt-1 border-t border-[var(--border-subtle)] text-[10px]">
                  <span className="text-[var(--text-muted)] truncate">
                    {shot.dialogue.trim() ? `「${shot.dialogue.trim()}」` : "无对白"}
                  </span>
                  <div className="flex items-center gap-1 shrink-0">
                    {shot.performanceSheet && (
                      <span className="px-1.5 py-0.5 rounded bg-[var(--accent-primary-soft)] text-[var(--accent-primary-text)] inline-flex items-center gap-0.5">
                        <Clapperboard className="w-2.5 h-2.5" /> 表演单
                      </span>
                    )}
                    {warnCount > 0 && (
                      <span className="px-1.5 py-0.5 rounded bg-[var(--accent-amber-soft)] text-[var(--accent-amber-text)] inline-flex items-center gap-0.5 tabular-nums">
                        <AlertTriangle className="w-2.5 h-2.5" /> {warnCount}
                      </span>
                    )}
                  </div>
                </div>
              </div>
            </button>
          );
        })}
      </div>
    </div>
  );
}
