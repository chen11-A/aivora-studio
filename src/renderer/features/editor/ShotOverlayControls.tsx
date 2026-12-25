import { useState } from "react";
import { Layers, Sparkles, Trash2 } from "lucide-react";
import { buildDefaultOverlayCard, OVERLAY_PRESETS } from "@shared/soundscape";
import { resolveActiveVisualTake } from "@shared/media-selection";
import { isTimedVisualReviewCurrent, makeTimedVisualReview } from "@shared/timed-visual-review";
import type { OverlayPreset, Shot, ShotOverlayCard } from "@shared/types/domain";
import { CollapsibleRegion } from "../../components/ui/CollapsibleRegion";
import { useStudioStore } from "../../store/useStudioStore";

export function ShotOverlayControls(props: {
  shot: Shot;
  onChange: (overlayCard: ShotOverlayCard | null) => void;
}) {
  const { shot, onChange } = props;
  const card = shot.overlayCard ?? null;
  const takes = useStudioStore((store) => store.workspace?.takes);
  const visual = takes ? resolveActiveVisualTake(shot, takes) : null;
  const [open, setOpen] = useState(Boolean(card));
  const activeMeta = card ? OVERLAY_PRESETS.find((p) => p.id === card.preset) : null;

  function applyPreset(preset: OverlayPreset) {
    setOpen(true);
    const next = buildDefaultOverlayCard(preset, {
      title: preset === "character_card" && shot.speaker.trim() ? shot.speaker.trim() : undefined,
      durationSec: Number(Math.min(Math.max(1.2, shot.durationSec - 0.3), 2.4).toFixed(1)),
    });
    onChange(next);
  }

  return (
    <div
      data-testid="shot-overlay-controls"
      className="rounded-xl p-2.5 bg-[var(--bg-inset)] border border-[var(--border-subtle)] flex flex-col gap-2"
    >
      <button
        type="button"
        data-testid="toggle-overlay-controls"
        onClick={() => setOpen((v) => !v)}
        className="w-full flex items-center justify-between gap-2 text-left cursor-pointer"
      >
        <span className="text-[11px] font-medium text-[var(--text-secondary)] flex items-center gap-1.5 truncate">
          <Layers className="w-3.5 h-3.5 text-[#a78bfa] shrink-0" />
          <span className="truncate">2D 漫剧包装层（弹窗 / 名牌 / 片头）</span>
        </span>
        <span className="text-[10px] text-[var(--accent-primary-text)] shrink-0">
          {activeMeta ? activeMeta.label : "未启用"}
        </span>
      </button>

      <CollapsibleRegion open={open}>
        <div className="flex flex-col gap-2 pt-2 border-t border-[var(--border-subtle)]">
          <div className="grid grid-cols-2 gap-1">
            {OVERLAY_PRESETS.map((p) => {
              const active = card?.preset === p.id;
              return (
                <button
                  key={p.id}
                  type="button"
                  data-testid={`overlay-preset-${p.id}`}
                  title={p.hint}
                  onClick={() => applyPreset(p.id)}
                  className={`h-7 px-2 rounded-md border text-[10px] cursor-pointer truncate text-left flex items-center gap-1 ${
                    active
                      ? "bg-[var(--accent-primary-soft)] border-[var(--accent-primary)] text-[var(--text-primary)] font-medium"
                      : "bg-[var(--bg-surface)] border-[var(--border-subtle)] text-[var(--text-secondary)] hover:border-[var(--border-strong)]"
                  }`}
                >
                  <Sparkles className="w-2.5 h-2.5 shrink-0" style={{ color: p.defaultAccent }} />
                  <span className="truncate">{p.label}</span>
                </button>
              );
            })}
          </div>

          {card && (
            <div className="flex flex-col gap-1.5 pt-1">
              {visual?.kind === "video" && <button type="button" disabled={!visual.mediaSha256} onClick={() => onChange({ ...card, visualReview: makeTimedVisualReview(shot, visual, card) })}>{!visual.mediaSha256 ? "素材缺摘要，请重新导入" : isTimedVisualReviewCurrent(shot, visual, card) ? "已核对当前画面" : "核对当前画面后确认包装时码"}</button>}
              <input
                type="text"
                data-testid="overlay-title-input"
                value={card.title}
                onChange={(e) => onChange({ ...card, title: e.target.value })}
                placeholder="主标题（如：【系统提示】任务激活 / 角色名）"
                className="input-field h-7 px-2 text-[11px]"
              />
              <input
                type="text"
                data-testid="overlay-subtitle-input"
                value={card.subtitle}
                onChange={(e) => onChange({ ...card, subtitle: e.target.value })}
                placeholder="副标题 / 数值说明"
                className="input-field h-7 px-2 text-[11px]"
              />
              <div className="grid grid-cols-[1fr_1fr_auto] gap-1.5 items-center text-[10px] text-[var(--text-muted)]">
                <label className="flex items-center gap-1 min-w-0">
                  <span className="whitespace-nowrap shrink-0">出现</span>
                  <input
                    type="number"
                    min={0}
                    max={shot.durationSec}
                    step={0.1}
                    value={card.startSec}
                    onChange={(e) =>
                      onChange({ ...card, startSec: Math.max(0, Number(e.target.value) || 0) })
                    }
                    className="w-full min-w-0 h-6 px-1.5 rounded bg-[var(--bg-surface)] border border-[var(--border-subtle)] text-[var(--text-primary)] tabular-nums"
                  />
                </label>
                <label className="flex items-center gap-1 min-w-0">
                  <span className="whitespace-nowrap shrink-0">持续</span>
                  <input
                    type="number"
                    min={0.6}
                    max={15}
                    step={0.1}
                    value={card.durationSec}
                    onChange={(e) =>
                      onChange({ ...card, durationSec: Math.max(0.6, Number(e.target.value) || 1.5) })
                    }
                    className="w-full min-w-0 h-6 px-1.5 rounded bg-[var(--bg-surface)] border border-[var(--border-subtle)] text-[var(--text-primary)] tabular-nums"
                  />
                </label>
                <button
                  type="button"
                  data-testid="btn-clear-overlay"
                  onClick={() => onChange(null)}
                  title="移除当前镜头包装卡"
                  className="h-6 px-2 rounded bg-[var(--bg-surface)] border border-[var(--border-subtle)] hover:text-[var(--accent-danger-text)] inline-flex items-center gap-0.5 cursor-pointer"
                >
                  <Trash2 className="w-3 h-3" /> 清除
                </button>
              </div>
            </div>
          )}
        </div>
      </CollapsibleRegion>
    </div>
  );
}
