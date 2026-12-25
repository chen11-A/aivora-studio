import { useState } from "react";
import { CloudRain, Plus, Trash2, Volume2, Zap } from "lucide-react";
import { ACTION_SFX_OPTIONS, AMBIENCE_PRESETS } from "@shared/soundscape";
import { isTimedVisualReviewCurrent, makeTimedVisualReview } from "@shared/timed-visual-review";
import { resolveActiveVisualTake } from "@shared/media-selection";
import type { ActionSfxKind, AmbiencePreset, Shot, ShotActionSfx } from "@shared/types/domain";
import { CollapsibleRegion } from "../../components/ui/CollapsibleRegion";
import { getDesktopClient } from "../../lib/desktop-client";
import { useStudioStore } from "../../store/useStudioStore";
import { previewActionSfxOnce, previewAmbienceOnce } from "./useSoundscapePreviewAudio";

export function SoundscapeControls(props: {
  projectId: string;
  episodeId: string;
  ambiencePreset: AmbiencePreset;
  ambienceVolumeDb: number;
  currentShot: Shot | null;
  currentOffsetSec?: number;
  getCurrentOffsetSec?: () => number;
  onUpdateShotActionSfx: (shotId: string, cues: ShotActionSfx[]) => void;
}) {
  const {
    projectId,
    episodeId,
    ambiencePreset,
    ambienceVolumeDb,
    currentShot,
    currentOffsetSec = 0,
    getCurrentOffsetSec,
    onUpdateShotActionSfx,
  } = props;
  const showToast = useStudioStore((s) => s.showToast);
  const takes = useStudioStore((s) => s.workspace?.takes);
  const [open, setOpen] = useState(false);
  const [newKind, setNewKind] = useState<ActionSfxKind>("sword");
  const [saving, setSaving] = useState(false);

  const cues = currentShot?.actionSfxCues ?? [];
  const visual = currentShot && takes ? resolveActiveVisualTake(currentShot, takes) : null;
  const activeAmb = AMBIENCE_PRESETS.find((p) => p.id === ambiencePreset) ?? AMBIENCE_PRESETS[0]!;

  async function saveAmbience(nextPreset: AmbiencePreset, nextDb: number) {
    setSaving(true);
    try {
      const res = await getDesktopClient().updateEpisodeSoundscape({
        projectId,
        episodeId,
        ambiencePreset: nextPreset,
        ambienceVolumeDb: nextDb,
      });
      if (res.ok && res.workspace) {
        useStudioStore.setState({ workspace: res.workspace, saveState: "saved" });
        if (nextPreset !== "none") previewAmbienceOnce(nextPreset);
      }
      showToast(res.message, 2200);
    } finally {
      setSaving(false);
    }
  }

  function handleAddActionSfx() {
    if (!currentShot) return;
    const liveOffset = getCurrentOffsetSec ? getCurrentOffsetSec() : currentOffsetSec;
    const nextOffset = Number(Math.max(0, Math.min(currentShot.durationSec - 0.1, liveOffset || 0.4)).toFixed(1));
    const nextCue: ShotActionSfx = {
      id: `asfx_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
      kind: newKind,
      offsetSec: nextOffset,
      volumeDb: -8,
    };
    onUpdateShotActionSfx(currentShot.id, [...cues, nextCue]);
    previewActionSfxOnce(newKind);
  }

  return (
    <div
      data-testid="soundscape-controls"
      className="rounded-xl p-2.5 bg-[var(--bg-inset)] border border-[var(--border-subtle)] flex flex-col gap-2"
    >
      <button
        type="button"
        data-testid="toggle-soundscape-controls"
        onClick={() => setOpen((v) => !v)}
        className="w-full flex items-center justify-between gap-2 text-left cursor-pointer"
      >
        <span className="text-[11px] font-medium text-[var(--text-secondary)] flex items-center gap-1.5 truncate">
          <CloudRain className="w-3.5 h-3.5 text-[#38bdf8] shrink-0" />
          <span className="truncate">4 轨声景（环境底噪 · 镜内动作音效）</span>
        </span>
        <span className="text-[10px] text-[var(--accent-primary-text)] shrink-0 tabular-nums">
          {ambiencePreset !== "none" ? activeAmb.shortLabel : "无底噪"} · {cues.length} 音效
        </span>
      </button>

      <CollapsibleRegion open={open}>
        <div className="flex flex-col gap-2.5 pt-2 border-t border-[var(--border-subtle)]">
          {/* Episode Ambience Bed */}
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-1 text-[10px] text-[var(--text-muted)]">
              <span>本集环境底噪（对白自动压低 5 dB）</span>
              {ambiencePreset !== "none" && (
                <button
                  type="button"
                  data-testid="btn-preview-ambience"
                  onClick={() => previewAmbienceOnce(ambiencePreset)}
                  className="text-[var(--accent-primary-text)] hover:underline inline-flex items-center gap-0.5 cursor-pointer"
                >
                  <Volume2 className="w-3 h-3" /> 试听
                </button>
              )}
            </div>
            <div className="grid grid-cols-3 gap-1">
              {AMBIENCE_PRESETS.map((p) => {
                const active = p.id === ambiencePreset;
                return (
                  <button
                    key={p.id}
                    type="button"
                    disabled={saving}
                    data-testid={`ambience-preset-${p.id}`}
                    title={p.hint}
                    onClick={() => void saveAmbience(p.id, ambienceVolumeDb)}
                    className={`h-7 px-1.5 rounded-md border text-[10px] cursor-pointer truncate ${
                      active
                        ? "bg-[var(--accent-primary-soft)] border-[var(--accent-primary)] text-[var(--text-primary)] font-medium"
                        : "bg-[var(--bg-surface)] border-[var(--border-subtle)] text-[var(--text-secondary)] hover:border-[var(--border-strong)]"
                    }`}
                  >
                    {p.shortLabel}
                  </button>
                );
              })}
            </div>
            {ambiencePreset !== "none" && (
              <label className="flex items-center gap-2 text-[10px] text-[var(--text-muted)]">
                <span className="shrink-0">底噪音量</span>
                <input
                  type="range"
                  min={-36}
                  max={-12}
                  step={1}
                  value={ambienceVolumeDb}
                  onChange={(e) => void saveAmbience(ambiencePreset, Number(e.target.value))}
                  className="flex-1 accent-[#38bdf8]"
                />
                <span className="w-10 text-right tabular-nums">{ambienceVolumeDb}dB</span>
              </label>
            )}
          </div>

          {/* Current Shot Timestamped Action SFX */}
          {currentShot && (
            <div className="flex flex-col gap-1.5 pt-2 border-t border-[var(--border-subtle)]">
              <div className="text-[10px] text-[var(--text-muted)] flex items-center gap-1">
                <Zap className="w-3 h-3 text-[var(--accent-amber-text)]" />
                <span>本镜时间点动作音效（推门/雷鸣/拔剑/脚步/心跳/重击）</span>
              </div>
              <div className="flex items-center gap-1.5">
                <select
                  data-testid="action-sfx-kind-select"
                  value={newKind}
                  onChange={(e) => setNewKind(e.target.value as ActionSfxKind)}
                  className="input-field h-7 flex-1 text-[11px] px-2"
                >
                  {ACTION_SFX_OPTIONS.map((o) => (
                    <option key={o.id} value={o.id}>
                      {o.label}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  data-testid="btn-add-action-sfx"
                  onClick={handleAddActionSfx}
                  className="btn-secondary h-7 px-2 text-[10px] shrink-0"
                >
                  <Plus className="w-3 h-3" /> 添加打点
                </button>
              </div>
              {cues.length > 0 && (
                <div className="flex flex-col gap-1">
                  {cues.map((cue, idx) => {
                    const meta = ACTION_SFX_OPTIONS.find((o) => o.id === cue.kind);
                    return (
                      <div
                        key={cue.id}
                        data-testid={`action-sfx-item-${idx}`}
                        className="flex items-center gap-1.5 px-2 py-1 rounded-md bg-[var(--bg-surface)] border border-[var(--border-subtle)] text-[10px]"
                      >
                        <button
                          type="button"
                          onClick={() => previewActionSfxOnce(cue.kind)}
                          title="试听动作音效"
                          className="text-[var(--accent-amber-text)] font-medium hover:underline cursor-pointer shrink-0"
                        >
                          ⚡{meta?.shortLabel ?? cue.kind}
                        </button>
                        <label className="flex items-center gap-1 text-[var(--text-muted)] ml-auto">
                          <span>时刻</span>
                          <input
                            type="number"
                            min={0}
                            max={currentShot.durationSec}
                            step={0.1}
                            value={cue.offsetSec}
                            onChange={(e) => {
                              const nextVal = Math.max(0, Number(e.target.value) || 0);
                              onUpdateShotActionSfx(
                                currentShot.id,
                                cues.map((c) => (c.id === cue.id ? { ...c, offsetSec: Number(nextVal.toFixed(1)) } : c)),
                              );
                            }}
                            className="w-12 h-5 px-1 rounded bg-[var(--bg-inset)] border border-[var(--border-subtle)] text-[var(--text-primary)] tabular-nums"
                          />
                          <span>s</span>
                        </label>
                        {visual?.kind === "video" && <button type="button" disabled={!visual.mediaSha256} onClick={() => onUpdateShotActionSfx(currentShot.id, cues.map((c) => c.id === cue.id ? { ...c, visualReview: makeTimedVisualReview(currentShot, visual, c) } : c))}>
                          {!visual.mediaSha256 ? "素材缺摘要，请重新导入" : isTimedVisualReviewCurrent(currentShot, visual, cue) ? "已核对当前画面" : "核对当前画面后确认时码"}
                        </button>}
                        <button
                          type="button"
                          aria-label="删除音效"
                          onClick={() =>
                            onUpdateShotActionSfx(
                              currentShot.id,
                              cues.filter((c) => c.id !== cue.id),
                            )
                          }
                          className="text-[var(--text-muted)] hover:text-[var(--accent-danger-text)] cursor-pointer"
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>
      </CollapsibleRegion>
    </div>
  );
}
