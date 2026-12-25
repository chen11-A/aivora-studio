import {
  AlertTriangle,
  Box,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Compass,
  Globe2,
  Link2,
  RotateCcw,
  X,
} from "lucide-react";
import type { AxisContinuityReport } from "@shared/spatial-auto-blocking";
import type { Shot } from "@shared/types/domain";
import { SlidingSegmentedControl } from "../../components/ui/SlidingSegmentedControl";
import type { EditableKeyframeEdge, SpatialStageViewMode } from "./SpatialStageCanvas";

type Props = {
  currentShot: Shot;
  currentShotIdx: number;
  totalShots: number;
  hasPrevShot: boolean;
  hasNextShot: boolean;
  canInheritPrev: boolean;
  hasPrevEffectiveBlocking: boolean;
  actorCount: number;
  viewMode: SpatialStageViewMode;
  activeEdge: EditableKeyframeEdge;
  baking: boolean;
  axisReport: AxisContinuityReport;
  onSelectPrevShot?: () => void;
  onSelectNextShot?: () => void;
  onChangeViewMode: (mode: SpatialStageViewMode) => void;
  onChangeActiveEdge: (edge: EditableKeyframeEdge) => void;
  onInheritPrevEnd: () => void;
  onAutoReset: () => void;
  onFixAxis: () => void;
  /** 打开本场景 3D 空间（导入 / 云端生成真深度或 3D 主体；未关联场景时触发就地新建/绑定） */
  onOpenSceneWorld?: () => void;
  hasSceneAsset?: boolean;
  v3Actions?: React.ReactNode;
  onClose: () => void;
};

export function SpatialStageHeader(props: Props) {
  const {
    currentShot,
    currentShotIdx,
    totalShots,
    hasPrevShot,
    hasNextShot,
    canInheritPrev,
    hasPrevEffectiveBlocking,
    actorCount,
    viewMode,
    activeEdge,
    baking,
    axisReport,
    onSelectPrevShot,
    onSelectNextShot,
    onChangeViewMode,
    onChangeActiveEdge,
    onInheritPrevEnd,
    onAutoReset,
    onFixAxis,
    onOpenSceneWorld,
    hasSceneAsset = true,
    v3Actions,
    onClose,
  } = props;

  return (
    <>
      <header className="h-12 px-4 border-b border-[var(--border-subtle)] flex items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <Box className="w-4 h-4 text-[var(--accent-primary-text)] shrink-0" />
          {onSelectPrevShot && onSelectNextShot && totalShots > 1 && (
            <div className="inline-flex items-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] shrink-0">
              <button
                type="button"
                data-testid="spatial-prev-shot-btn"
                aria-label="上一镜"
                disabled={baking || !hasPrevShot}
                onClick={onSelectPrevShot}
                className="h-6 w-6 inline-flex items-center justify-center hover:bg-[var(--bg-hover)] disabled:opacity-35 cursor-pointer rounded-l-lg"
              >
                <ChevronLeft className="w-3.5 h-3.5" />
              </button>
              <span className="px-1.5 text-[10px] tabular-nums text-[var(--text-secondary)]">
                {currentShotIdx + 1}/{totalShots}
              </span>
              <button
                type="button"
                data-testid="spatial-next-shot-btn"
                aria-label="下一镜"
                disabled={baking || !hasNextShot}
                onClick={onSelectNextShot}
                className="h-6 w-6 inline-flex items-center justify-center hover:bg-[var(--bg-hover)] disabled:opacity-35 cursor-pointer rounded-r-lg"
              >
                <ChevronRight className="w-3.5 h-3.5" />
              </button>
            </div>
          )}
          <span className="text-[13px] font-semibold text-[var(--text-primary)] truncate">
            {currentShot.title}
          </span>
          <span className="text-[11px] text-[var(--text-muted)] shrink-0 hidden lg:inline">
            {currentShot.scale} / {currentShot.cameraMove} / {currentShot.durationSec}s
          </span>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <SlidingSegmentedControl
            ariaLabel="3D 视图模式"
            size="sm"
            tone="surface"
            value={viewMode}
            onChange={(v) => onChangeViewMode(v as SpatialStageViewMode)}
            options={[
              { id: "camera", content: () => <span>取景器</span> },
              { id: "topdown", content: () => <span>俯视沙盘</span> },
            ]}
          />
          <SlidingSegmentedControl
            ariaLabel="编辑起止关键帧"
            size="sm"
            tone="surface"
            value={activeEdge}
            onChange={(edge) => onChangeActiveEdge(edge as EditableKeyframeEdge)}
            options={[
              { id: "start", content: () => <span>起镜</span> },
              { id: "end", content: () => <span>收镜</span> },
            ]}
          />
          {canInheritPrev && (
            <button
              type="button"
              data-testid="spatial-inherit-prev-btn"
              onClick={onInheritPrevEnd}
              className="aivora-pressable h-7 px-2 rounded-lg bg-[var(--bg-inset)] hover:bg-[var(--bg-hover)] border border-[var(--border-subtle)] text-[11px] text-[var(--text-primary)] inline-flex items-center gap-1 cursor-pointer"
              title="将上一镜收镜时的角色坐标、高度、朝向及同场光源复制到本镜起点"
            >
              <Link2 className="w-3.5 h-3.5 text-[var(--accent-primary-text)]" />
              <span>接上镜终点</span>
            </button>
          )}
          <button
            type="button"
            data-testid="spatial-auto-reset-btn"
            onClick={onAutoReset}
            className="aivora-pressable h-7 px-2 rounded-lg bg-[var(--bg-inset)] hover:bg-[var(--bg-hover)] border border-[var(--border-subtle)] text-[11px] text-[var(--text-secondary)] inline-flex items-center gap-1 cursor-pointer"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            <span>AI 重排</span>
          </button>
          {onOpenSceneWorld && (
            <button
              type="button"
              data-testid={hasSceneAsset ? "spatial-open-scene-world-btn" : "spatial-bind-scene-btn"}
              onClick={onOpenSceneWorld}
              title={
                hasSceneAsset
                  ? "导入或云端生成本场景的真深度 / 3D 空间"
                  : "本镜尚未关联场景，点击就地新建本地场景或选择已有场景并关联"
              }
              className={`aivora-pressable h-7 px-2 rounded-lg border text-[11px] inline-flex items-center gap-1 cursor-pointer ${
                hasSceneAsset
                  ? "bg-[var(--bg-inset)] hover:bg-[var(--bg-hover)] border-[var(--border-subtle)] text-[var(--text-secondary)]"
                  : "bg-[var(--accent-primary-soft)] hover:bg-[var(--bg-hover)] border-[var(--accent-primary-border)] text-[var(--accent-primary-text)] font-medium"
              }`}
            >
              <Globe2 className="w-3.5 h-3.5" />
              <span>{hasSceneAsset ? "本场 3D 空间" : "关联/新建本地场景"}</span>
            </button>
          )}
          {v3Actions}
          <button
            type="button"
            aria-label="关闭 3D 沙盘"
            disabled={baking}
            onClick={onClose}
            className="p-1.5 rounded-lg hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </header>

      {axisReport.violated ? (
        <div
          role="alert"
          data-testid="spatial-axis-violation-banner"
          className="px-4 py-2 bg-[var(--accent-amber-soft)] border-b border-[var(--accent-amber-border)] flex items-center justify-between gap-3 text-[11px] text-[var(--accent-amber-text)] shrink-0"
        >
          <span className="inline-flex items-center gap-1.5">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            <span>{axisReport.message}</span>
          </span>
          <button
            type="button"
            data-testid="spatial-fix-axis-btn"
            onClick={onFixAxis}
            className="aivora-pressable h-6 px-2.5 rounded-md bg-[var(--accent-primary)] text-white font-medium inline-flex items-center gap-1 shrink-0 cursor-pointer"
          >
            <Compass className="w-3 h-3" />
            <span>一键镜像回正守轴机位</span>
          </button>
        </div>
      ) : axisReport.status === "consistent" ? (
        <div
          data-testid="spatial-axis-safe-banner"
          className="px-4 py-1.5 bg-[var(--accent-success-soft)] border-b border-[var(--accent-success-border)] flex items-center gap-1.5 text-[11px] text-[var(--accent-success-text)] shrink-0"
        >
          <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
          <span>沙盘站位未见左右反转，实际生成画面仍需复核。</span>
        </div>
      ) : hasPrevEffectiveBlocking && actorCount >= 2 ? (
        <div data-testid="spatial-axis-unknown-banner" className="px-4 py-1.5 text-[11px] text-[var(--text-secondary)]">{axisReport.message}</div>
      ) : null}
    </>
  );
}
