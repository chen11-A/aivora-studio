import { ChevronLeft, Film, Layers, Plus } from "lucide-react";
import {
  evaluateShotVisualStatus,
  isVideoMediaPath,
  resolvePreviewVisualTake,
  resolveShotTrimWindow,
} from "@shared/media-selection";
import type { Asset, Scene, Shot, Take } from "@shared/types/domain";

export function StoryboardShotRail(props: {
  epShots: Shot[];
  epScene: Scene | undefined;
  takes: Take[];
  assets: Asset[];
  visualContext?: { projectId: string; visualSpecs: import("@shared/types/visual-spec").VisualSpecVersion[] };
  currentShotId: string | null;
  sidebarCollapsed: boolean;
  resolveSrc: (mediaPath: string | null | undefined) => string | null;
  onSelectShot: (shotId: string) => void;
  onCreateShot: (sceneId: string) => void;
  onOpenBatchModal: () => void;
  onToggleSidebar: () => void;
}) {
  const {
    epShots,
    epScene,
    takes,
    assets,
    visualContext,
    currentShotId,
    sidebarCollapsed,
    resolveSrc,
    onSelectShot,
    onCreateShot,
    onOpenBatchModal,
    onToggleSidebar,
  } = props;

  return (
    <aside className="bg-[var(--bg-surface)] border-r border-[var(--border-subtle)] flex flex-col min-h-0 overflow-hidden">
      <div className="h-10 px-2.5 border-b border-[var(--border-subtle)] flex items-center justify-between gap-1 shrink-0">
        {!sidebarCollapsed && (
          <span className="text-[12px] font-semibold text-[var(--text-secondary)] truncate tabular-nums">
            镜头 ({epShots.length})
          </span>
        )}
        <div className="flex items-center gap-1 shrink-0">
          {!sidebarCollapsed && (
            <button
              type="button"
              data-testid="add-shot-btn"
              onClick={() => onCreateShot(epScene?.id ?? "")}
              className="aivora-pressable p-1 rounded-md hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
              title="新增镜头"
              aria-label="新增镜头"
            >
              <Plus className="w-3.5 h-3.5" />
            </button>
          )}
          {!sidebarCollapsed && (
            <button
              type="button"
              data-testid="open-batch-modal-btn"
              onClick={onOpenBatchModal}
              className="aivora-pressable h-6 px-2 rounded-md bg-[var(--accent-primary-soft)] hover:brightness-110 border border-[var(--accent-primary-border)] text-[10px] text-[var(--accent-primary-text)] font-medium flex items-center gap-1 cursor-pointer"
              title="一键为整集补齐缺失的配音、首帧或视频"
            >
              <Layers className="w-3 h-3" />
              <span>批量补齐</span>
            </button>
          )}
          <button
            type="button"
            onClick={onToggleSidebar}
            className="aivora-pressable p-1 rounded-md hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] cursor-pointer"
            title={sidebarCollapsed ? "展开镜头列表" : "收起镜头列表"}
          >
            <ChevronLeft
              className="w-3.5 h-3.5 transition-transform duration-[var(--dur-fast)] ease-[var(--ease-standard)]"
              style={{ transform: sidebarCollapsed ? "rotate(180deg)" : "rotate(0deg)" }}
            />
          </button>
        </div>
      </div>

      <div className="panel-scroll aivora-shot-rail-list flex-1 p-2 flex flex-col gap-1.5">
        {epShots.map((shot, idx) => {
          const take = resolvePreviewVisualTake(shot, takes);
          const thumbSrc = resolveSrc(take?.mediaPath);
          const active = shot.id === currentShotId;
          const freshness = evaluateShotVisualStatus(shot, takes, assets, visualContext);
          const win = resolveShotTrimWindow(shot);
          return (
            <button
              key={shot.id}
              type="button"
              data-testid={`shot-item-${idx}`}
              onClick={() => onSelectShot(shot.id)}
              className={`aivora-pressable aivora-shot-rail-item shrink-0 w-full text-left rounded-lg overflow-hidden border cursor-pointer ${
                active
                  ? "bg-[var(--accent-primary-soft)] border-[var(--accent-primary)] ring-1 ring-[var(--ring-focus)]"
                  : "bg-[var(--bg-inset)] border-[var(--border-subtle)] hover:border-[var(--border-strong)]"
              }`}
              title={shot.title}
            >
              {sidebarCollapsed ? (
                <div className="h-9 flex items-center justify-center text-[11px] font-semibold text-[var(--text-primary)] tabular-nums">
                  {String(idx + 1).padStart(2, "0")}
                </div>
              ) : (
                <>
                  <div className="aspect-video w-full bg-[var(--bg-canvas)] overflow-hidden relative">
                    {thumbSrc && !isVideoMediaPath(take?.mediaPath) ? (
                      <img src={thumbSrc} alt={shot.title} className="w-full h-full object-cover" />
                    ) : thumbSrc ? (
                      <video src={thumbSrc} muted preload="metadata" className="w-full h-full object-cover" />
                    ) : (
                      <div className="w-full h-full flex items-center justify-center text-[var(--text-muted)]">
                        <Film className="w-4 h-4" />
                      </div>
                    )}
                    <div className="absolute top-1 left-1 flex items-center gap-1">
                      {take && (
                        <span className="px-1.5 py-0.5 rounded bg-[var(--bg-overlay-chip)] text-[10px] text-[#34d399] tabular-nums">
                          版本 {take.versionNumber}
                        </span>
                      )}
                      {freshness.state === "stale" && (
                        <span className="px-1.5 py-0.5 rounded bg-[var(--accent-amber)] text-[10px] text-black font-semibold">
                          待更新
                        </span>
                      )}
                    </div>
                    <span className="absolute bottom-1 right-1 px-1.5 py-0.5 rounded bg-[var(--bg-overlay-chip)] text-[10px] text-white tabular-nums">
                      {win.effectiveDurationSec}s
                    </span>
                  </div>
                  <div className="px-2 py-1.5">
                    <div className="text-[11px] font-medium text-[var(--text-primary)] truncate">
                      {shot.title}
                    </div>
                    <div className="text-[10px] text-[var(--text-muted)] truncate flex items-center gap-1">
                      <span>
                        {shot.scale} · {shot.cameraMove}
                      </span>
                      {shot.keyBeat && (
                        <span className="text-[var(--accent-success-text)] font-medium">· 关键</span>
                      )}
                      {shot.videoPlanMode === "still_motion" && (
                        <span className="opacity-80">· 静帧</span>
                      )}
                      {shot.speakerStatus === "unconfirmed" && (
                        <span className="text-[var(--accent-amber-text)] font-medium">· 待定说话人</span>
                      )}
                    </div>
                  </div>
                </>
              )}
            </button>
          );
        })}
      </div>
    </aside>
  );
}
