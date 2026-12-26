import { useState } from "react";
import { Crop, Flame, Gauge, Palette, RotateCcw, Scissors, Snowflake } from "lucide-react";
import type { ColorGradePreset, Shot, ShotColorGradeOverride, ShotReframe } from "@shared/types/domain";
import {
  COLOR_GRADE_OPTIONS,
  hasActiveReframe,
  IMPACT_FX_OPTIONS,
  PLAYBACK_RATE_OPTIONS,
  resolveEffectiveColorGrade,
} from "@shared/types/v24-cinematics";
import { CollapsibleRegion } from "../../components/ui/CollapsibleRegion";
import { getDesktopClient } from "../../lib/desktop-client";
import { useStudioStore } from "../../store/useStudioStore";
import { LongTakeSplitModal } from "./LongTakeSplitModal";
import { MotionReviewPanel } from "./MotionReviewPanel";

export function ShotCinematicControls(props: {
  projectId: string;
  episodeId: string;
  episodeColorGrade: ColorGradePreset;
  shot: Shot;
  onUpdateShot: (patch: Partial<Shot>) => void;
}) {
  const { projectId, episodeId, episodeColorGrade, shot, onUpdateShot } = props;
  const workspace = useStudioStore((s) => s.workspace);
  const showToast = useStudioStore((s) => s.showToast);

  const playbackRate = shot.playbackRate ?? 1;
  const freezeTailSec = shot.freezeTailSec ?? 0;
  const impactFx = shot.impactFx ?? "none";
  const shotGrade: ShotColorGradeOverride = shot.colorGradePreset ?? "inherit";
  const effGrade = resolveEffectiveColorGrade(episodeColorGrade, shotGrade);
  const reframe: ShotReframe = shot.reframe ?? { zoom: 1, panX: 0, panY: 0 };
  const reframeActive = hasActiveReframe(shot.reframe);
  const selectedVideoTake =
    workspace?.takes.find((t) => t.id === shot.selectedVideoTakeId && t.kind === "video") ?? null;

  const hasAnyActive =
    Math.abs(playbackRate - 1) > 0.01 ||
    freezeTailSec > 0.01 ||
    impactFx !== "none" ||
    effGrade !== "none" ||
    reframeActive;

  const [open, setOpen] = useState(hasAnyActive);
  const [savingGrade, setSavingGrade] = useState(false);
  const [splitModalOpen, setSplitModalOpen] = useState(false);

  const summaryBits: string[] = [];
  if (Math.abs(playbackRate - 1) > 0.01) summaryBits.push(`${playbackRate}x`);
  if (freezeTailSec > 0.01) summaryBits.push(`定格${freezeTailSec}s`);
  if (impactFx !== "none") {
    summaryBits.push(IMPACT_FX_OPTIONS.find((o) => o.id === impactFx)?.shortLabel ?? "");
  }
  if (effGrade !== "none") {
    summaryBits.push(COLOR_GRADE_OPTIONS.find((o) => o.id === effGrade)?.shortLabel ?? "");
  }
  if (reframeActive) summaryBits.push(`${reframe.zoom.toFixed(1)}×构图`);

  async function handleEpisodeGrade(preset: ColorGradePreset) {
    setSavingGrade(true);
    try {
      const res = await getDesktopClient().updateEpisodeColorGrade({
        projectId,
        episodeId,
        colorGradePreset: preset,
      });
      if (res.ok && res.workspace) {
        useStudioStore.setState({ workspace: res.workspace });
      }
      showToast(res.message);
    } finally {
      setSavingGrade(false);
    }
  }

  function updateReframe(next: Partial<ShotReframe>) {
    const merged: ShotReframe = {
      zoom: Number(Math.max(1, Math.min(2.5, next.zoom ?? reframe.zoom)).toFixed(2)),
      panX: Number(Math.max(-1, Math.min(1, next.panX ?? reframe.panX)).toFixed(2)),
      panY: Number(Math.max(-1, Math.min(1, next.panY ?? reframe.panY)).toFixed(2)),
    };
    onUpdateShot({ reframe: hasActiveReframe(merged) ? merged : null });
  }

  return (
    <div
      data-testid="shot-cinematic-controls"
      className="rounded-xl p-2.5 bg-[var(--bg-inset)] border border-[var(--border-subtle)] flex flex-col gap-2"
    >
      <button
        type="button"
        data-testid="toggle-cinematic-controls"
        onClick={() => setOpen((v) => !v)}
        className="w-full flex items-center justify-between gap-2 text-left cursor-pointer"
      >
        <span className="text-[11px] font-medium text-[var(--text-secondary)] flex items-center gap-1.5 truncate">
          <Flame className="w-3.5 h-3.5 text-amber-400 shrink-0" />
          <span className="truncate">变速、特效、调色与重构</span>
        </span>
        <span className="text-[10px] text-[var(--accent-primary-text)] shrink-0 truncate max-w-[130px]">
          {summaryBits.length > 0 ? summaryBits.join(" · ") : "标准直出"}
        </span>
      </button>

      <CollapsibleRegion open={open}>
        <div className="flex flex-col gap-2.5 pt-2 border-t border-[var(--border-subtle)]">
          {/* Speed Control */}
          <div className="flex flex-col gap-1">
            <div className="flex items-center justify-between text-[10px] text-[var(--text-muted)]">
              <span className="flex items-center gap-1">
                <Gauge className="w-3 h-3 text-sky-400" /> 镜头变速（0.5x 慢镜 / 2x 快剪）
              </span>
              <span className="tabular-nums text-[var(--text-primary)] font-medium">{playbackRate}x</span>
            </div>
            <div className="grid grid-cols-6 gap-1">
              {PLAYBACK_RATE_OPTIONS.map((rate) => {
                const active = Math.abs(playbackRate - rate) < 0.01;
                return (
                  <button
                    key={rate}
                    type="button"
                    data-testid={`speed-rate-${rate}`}
                    onClick={() => onUpdateShot({ playbackRate: rate })}
                    className={`h-6 rounded border text-[10px] tabular-nums cursor-pointer ${
                      active
                        ? "bg-[var(--accent-primary-soft)] border-[var(--accent-primary)] text-[var(--text-primary)] font-semibold"
                        : "bg-[var(--bg-surface)] border-[var(--border-subtle)] text-[var(--text-secondary)] hover:border-[var(--border-strong)]"
                    }`}
                  >
                    {rate}x
                  </button>
                );
              })}
            </div>
          </div>

          {/* Freeze Tail Hold */}
          <div className="flex flex-col gap-1">
            <div className="flex items-center justify-between text-[10px] text-[var(--text-muted)]">
              <span className="flex items-center gap-1">
                <Snowflake className="w-3 h-3 text-cyan-400" /> 末帧定格时长（悬念/名牌定格）
              </span>
              <span className="tabular-nums text-[var(--text-primary)]">{freezeTailSec.toFixed(1)}s</span>
            </div>
            <input
              type="range"
              data-testid="freeze-tail-slider"
              min={0}
              max={3}
              step={0.2}
              value={freezeTailSec}
              onChange={(e) => onUpdateShot({ freezeTailSec: Number(e.target.value) })}
              className="w-full accent-[#38bdf8] h-1.5 cursor-pointer"
            />
          </div>

          {/* Impact FX */}
          <div className="flex flex-col gap-1">
            <span className="text-[10px] text-[var(--text-muted)]">入镜冲击特效</span>
            <div className="grid grid-cols-4 gap-1">
              {IMPACT_FX_OPTIONS.map((fx) => {
                const active = impactFx === fx.id;
                return (
                  <button
                    key={fx.id}
                    type="button"
                    data-testid={`impact-fx-${fx.id}`}
                    title={fx.hint}
                    onClick={() => onUpdateShot({ impactFx: fx.id })}
                    className={`h-6 px-1 rounded border text-[10px] truncate cursor-pointer ${
                      active
                        ? "bg-[var(--accent-amber-soft)] border-[var(--accent-amber)] text-[var(--accent-amber-ink)] font-medium"
                        : "bg-[var(--bg-surface)] border-[var(--border-subtle)] text-[var(--text-secondary)] hover:border-[var(--border-strong)]"
                    }`}
                  >
                    {fx.label}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Stylized Stop-Motion Frame Cadence (v3.2 P1-3) */}
          <div className="flex flex-col gap-1">
            <span className="text-[10px] text-[var(--text-muted)]">风格化抽帧定格（导出时零漂移保持原时长）</span>
            <div className="grid grid-cols-3 gap-1">
              {([
                ["native", "原生流畅"],
                ["stop_motion_12fps", "12fps 一拍二"],
                ["stop_motion_8fps", "8fps 强定格"],
              ] as const).map(([id, label]) => {
                const active = (shot.frameCadence ?? "native") === id;
                return (
                  <button
                    key={id}
                    type="button"
                    data-testid={`frame-cadence-${id}`}
                    onClick={() => onUpdateShot({ frameCadence: id })}
                    className={`h-6 px-1 rounded border text-[10px] truncate cursor-pointer ${
                      active
                        ? "bg-[var(--accent-primary-soft)] border-[var(--accent-primary)] text-[var(--text-primary)] font-medium"
                        : "bg-[var(--bg-surface)] border-[var(--border-subtle)] text-[var(--text-secondary)] hover:border-[var(--border-strong)]"
                    }`}
                  >
                    {label}
                  </button>
                );
              })}
            </div>
          </div>

          <MotionReviewPanel key={JSON.stringify([shot.id, shot.selectedVideoTakeId, shot.trimInSec, shot.trimOutSec, shot.playbackRate, shot.freezeTailSec, shot.impactFx, shot.reframe])} projectId={projectId} shot={shot} />

          {/* Color Grade: Episode default + per-shot override */}
          <div className="flex flex-col gap-1.5 pt-1 border-t border-[var(--border-subtle)]">
            <div className="flex items-center justify-between text-[10px] text-[var(--text-muted)]">
              <span className="flex items-center gap-1">
                <Palette className="w-3 h-3 text-violet-400" /> 电影调色（整集默认）
              </span>
              {savingGrade && <span className="text-[9px]">保存中…</span>}
            </div>
            <div className="grid grid-cols-3 gap-1">
              {COLOR_GRADE_OPTIONS.map((g) => {
                const active = episodeColorGrade === g.id;
                return (
                  <button
                    key={g.id}
                    type="button"
                    data-testid={`episode-grade-${g.id}`}
                    title={g.hint}
                    disabled={savingGrade}
                    onClick={() => void handleEpisodeGrade(g.id)}
                    className={`h-6 px-1.5 rounded border text-[10px] flex items-center gap-1 truncate cursor-pointer ${
                      active
                        ? "bg-[var(--accent-primary-soft)] border-[var(--accent-primary)] text-[var(--text-primary)] font-medium"
                        : "bg-[var(--bg-surface)] border-[var(--border-subtle)] text-[var(--text-secondary)] hover:border-[var(--border-strong)]"
                    }`}
                  >
                    <span className="w-2 h-2 rounded-full shrink-0" style={{ backgroundColor: g.swatchColor }} />
                    <span className="truncate">{g.label}</span>
                  </button>
                );
              })}
            </div>
            <label className="flex items-center justify-between gap-2 text-[10px] text-[var(--text-muted)]">
              <span className="whitespace-nowrap shrink-0">本镜覆写</span>
              <select
                data-testid="shot-grade-override-select"
                value={shotGrade}
                onChange={(e) => onUpdateShot({ colorGradePreset: e.target.value as ShotColorGradeOverride })}
                className="h-6 flex-1 min-w-0 px-1.5 rounded bg-[var(--bg-surface)] border border-[var(--border-subtle)] text-[10px] text-[var(--text-primary)]"
              >
                <option value="inherit">沿用本集默认</option>
                {COLOR_GRADE_OPTIONS.map((g) => (
                  <option key={g.id} value={g.id}>
                    仅本镜：{g.label}
                  </option>
                ))}
              </select>
            </label>
          </div>

          {/* Focal Reframe (Zoom / PanX / PanY) */}
          <div className="flex flex-col gap-1.5 pt-1 border-t border-[var(--border-subtle)]">
            <div className="flex items-center justify-between text-[10px] text-[var(--text-muted)]">
              <span className="flex items-center gap-1">
                <Crop className="w-3 h-3 text-emerald-400" /> 焦距构图重构（横竖屏防切脸）
              </span>
              {reframeActive && (
                <button
                  type="button"
                  data-testid="btn-reset-reframe"
                  onClick={() => onUpdateShot({ reframe: null })}
                  className="text-[10px] text-[var(--accent-primary-text)] hover:underline inline-flex items-center gap-0.5 cursor-pointer"
                >
                  <RotateCcw className="w-2.5 h-2.5" /> 重置
                </button>
              )}
            </div>
            <label className="flex items-center gap-2 text-[10px] text-[var(--text-muted)]">
              <span className="w-12 whitespace-nowrap shrink-0">缩放 {reframe.zoom.toFixed(1)}×</span>
              <input
                type="range"
                data-testid="reframe-zoom-slider"
                min={1}
                max={2.5}
                step={0.05}
                value={reframe.zoom}
                onChange={(e) => updateReframe({ zoom: Number(e.target.value) })}
                className="flex-1 accent-[#10b981] h-1.5 cursor-pointer"
              />
            </label>
            <div className="grid grid-cols-2 gap-2">
              <label className="flex items-center gap-1.5 text-[10px] text-[var(--text-muted)]">
                <span className="whitespace-nowrap shrink-0">左右</span>
                <input
                  type="range"
                  data-testid="reframe-panx-slider"
                  min={-1}
                  max={1}
                  step={0.05}
                  value={reframe.panX}
                  onChange={(e) => updateReframe({ panX: Number(e.target.value) })}
                  className="w-full accent-[#10b981] h-1.5 cursor-pointer"
                />
              </label>
              <label className="flex items-center gap-1.5 text-[10px] text-[var(--text-muted)]">
                <span className="whitespace-nowrap shrink-0">上下</span>
                <input
                  type="range"
                  data-testid="reframe-pany-slider"
                  min={-1}
                  max={1}
                  step={0.05}
                  value={reframe.panY}
                  onChange={(e) => updateReframe({ panY: Number(e.target.value) })}
                  className="w-full accent-[#10b981] h-1.5 cursor-pointer"
                />
              </label>
            </div>
          </div>

          {workspace && selectedVideoTake && (
            <div className="pt-1.5 border-t border-[var(--border-subtle)] flex items-center justify-between gap-2">
              <span className="text-[10px] text-[var(--text-muted)]">
                长原片共享切分（零复制）
              </span>
              <button
                type="button"
                data-testid="btn-open-long-take-split"
                onClick={() => setSplitModalOpen(true)}
                className="btn-secondary h-6 px-2 text-[10px] inline-flex items-center gap-1 cursor-pointer"
              >
                <Scissors className="w-3 h-3" /> 多切点拆镜
              </button>
            </div>
          )}
        </div>
      </CollapsibleRegion>

      {workspace && splitModalOpen && (
        <LongTakeSplitModal
          open={splitModalOpen}
          workspace={workspace}
          shot={shot}
          videoTake={selectedVideoTake}
          onClose={() => setSplitModalOpen(false)}
        />
      )}
    </div>
  );
}
