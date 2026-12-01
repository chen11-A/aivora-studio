import { useEffect, useState } from "react";
import { Blend, Eye, Loader2, X, Zap } from "lucide-react";
import { SEAM_SFX_OPTIONS } from "@shared/bgm-cues";
import type { SeamSfxKind, Shot, ShotSeamType } from "@shared/types/domain";
import { SlidingSegmentedControl } from "../../components/ui/SlidingSegmentedControl";
import { getDesktopClient } from "../../lib/desktop-client";
import { flushPendingSaves, useStudioStore } from "../../store/useStudioStore";
import { previewSeamSfxOnce } from "./useSeamPreviewAudio";

const SEAM_TYPES: Array<{ id: ShotSeamType; label: string }> = [
  { id: "cut", label: "硬切" },
  { id: "tail_match", label: "末帧接" },
  { id: "dissolve", label: "叠化" },
  { id: "dip_to_black", label: "淡黑" },
];

export function ShotSeamControls(props: {
  projectId: string;
  episodeId: string;
  shot: Shot;
  isLastShot: boolean;
  onUpdate: (patch: {
    seamTransitionType?: ShotSeamType;
    seamTransitionSec?: number;
    audioJcutSec?: number;
    seamSfxType?: SeamSfxKind;
  }) => void;
}) {
  const { projectId, episodeId, shot, isLastShot, onUpdate } = props;
  const showToast = useStudioStore((s) => s.showToast);
  const [rendering, setRendering] = useState(false);
  const [previewSrc, setPreviewSrc] = useState<string | null>(null);
  const [previewNote, setPreviewNote] = useState<string | null>(null);

  useEffect(() => {
    setPreviewSrc(null);
    setPreviewNote(null);
  }, [
    shot.id,
    shot.seamTransitionType,
    shot.seamTransitionSec,
    shot.audioJcutSec,
    shot.seamSfxType,
    shot.trimInSec,
    shot.trimOutSec,
    shot.durationSec,
  ]);

  if (isLastShot) return null;

  const seamType: ShotSeamType = shot.seamTransitionType ?? "cut";
  const seamSec = shot.seamTransitionSec ?? 0.4;
  const jcutSec = shot.audioJcutSec ?? 0;
  const seamSfx: SeamSfxKind = shot.seamSfxType ?? "none";

  async function handlePreviewSeam() {
    const flushed = await flushPendingSaves();
    if (!flushed) {
      showToast("保存失败，请先重试保存后再渲染接缝试片");
      return;
    }
    setRendering(true);
    try {
      const client = getDesktopClient();
      const res = await client.previewShotSeam({ projectId, episodeId, shotId: shot.id });
      if (res.ok && res.mediaPath) {
        setPreviewSrc(`${client.mediaUrl(projectId, res.mediaPath)}?t=${Date.now()}`);
        setPreviewNote(res.message);
      } else {
        showToast(res.message || "接缝试片渲染失败");
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : "接缝试片渲染失败");
    } finally {
      setRendering(false);
    }
  }

  return (
    <div
      data-testid="editor-shot-seam-card"
      className="rounded-xl p-2.5 bg-[var(--bg-inset)] border border-[var(--border-subtle)] flex flex-col gap-2"
    >
      <div className="flex items-center justify-between gap-2 text-[11px]">
        <span className="text-[var(--text-secondary)] flex items-center gap-1.5 font-medium truncate" title="接缝转场、音画错峰与短音效（本镜 → 下镜）">
          <Blend className="w-3.5 h-3.5 text-[var(--accent-primary-text)] shrink-0" />
          <span className="truncate">接缝转场与音画错峰</span>
        </span>
        <button
          type="button"
          data-testid="btn-preview-seam"
          disabled={rendering}
          onClick={() => void handlePreviewSeam()}
          className="btn-secondary h-6 px-2 text-[10px] shrink-0"
          title="使用与正式导出相同的 FFmpeg 管线渲染本接缝前后短试片（含裁切点、转场、J/L-Cut 与短音效）"
        >
          {rendering ? <Loader2 className="w-3 h-3 animate-spin" /> : <Eye className="w-3 h-3" />}
          <span>{rendering ? "渲染中…" : "看接缝"}</span>
        </button>
      </div>

      {previewSrc && (
        <div
          data-testid="seam-preview-player"
          className="rounded-lg overflow-hidden border border-[var(--border-strong)] bg-black flex flex-col"
        >
          <div className="flex items-center justify-between px-2 py-1 bg-[var(--bg-surface)] text-[10px] text-[var(--text-secondary)]">
            <span className="truncate">{previewNote ?? "真实渲染接缝试片"}</span>
            <button
              type="button"
              aria-label="关闭接缝试片"
              onClick={() => setPreviewSrc(null)}
              className="p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
            >
              <X className="w-3 h-3" />
            </button>
          </div>
          <video
            src={previewSrc}
            controls
            autoPlay
            playsInline
            className="w-full max-h-[160px] object-contain bg-black"
          />
        </div>
      )}

      <SlidingSegmentedControl
        ariaLabel="接缝转场类型"
        size="sm"
        tone="surface"
        fullWidth
        value={seamType}
        onChange={(nextType) => onUpdate({ seamTransitionType: nextType })}
        options={SEAM_TYPES.map((st) => ({
          id: st.id,
          content: () => <span>{st.label}</span>,
        }))}
      />

      <div className="grid grid-cols-2 gap-2 text-[11px]">
        {(seamType === "dissolve" || seamType === "dip_to_black") ? (
          <label className="flex items-center gap-1 min-w-0 text-[var(--text-muted)]">
            <span className="whitespace-nowrap shrink-0">转场(s)</span>
            <input
              type="number"
              data-testid="seam-duration-input"
              min={0.3}
              max={0.8}
              step={0.1}
              value={seamSec}
              onChange={(e) => {
                const v = Math.max(0.3, Math.min(0.8, Number(e.target.value) || 0.4));
                onUpdate({ seamTransitionSec: Number(v.toFixed(1)) });
              }}
              className="w-full min-w-0 h-6 px-1.5 rounded bg-[var(--bg-surface)] border border-[var(--border-subtle)] text-[var(--text-primary)] tabular-nums text-[11px]"
            />
          </label>
        ) : (
          <div className="text-[10px] text-[var(--text-muted)] flex items-center">
            {seamType === "tail_match" ? "音轨自动 45ms 平滑防咔嗒" : "零耗时干净硬切"}
          </div>
        )}

        <label className="flex items-center gap-1 min-w-0 text-[var(--text-muted)]">
          <span className="whitespace-nowrap shrink-0" title="正值 J-Cut（下镜声音提前入画），负值 L-Cut（声画延后柔和交叠）">
            J/L-Cut
          </span>
          <input
            type="number"
            data-testid="seam-jcut-input"
            min={-0.8}
            max={0.8}
            step={0.1}
            value={jcutSec}
            onChange={(e) => {
              const v = Math.max(-0.8, Math.min(0.8, Number(e.target.value) || 0));
              onUpdate({ audioJcutSec: Number(v.toFixed(1)) });
            }}
            className="w-full min-w-0 h-6 px-1.5 rounded bg-[var(--bg-surface)] border border-[var(--border-subtle)] text-[var(--text-primary)] tabular-nums text-[11px]"
          />
        </label>
      </div>

      <div className="flex items-center justify-between gap-2 text-[11px] text-[var(--text-muted)]">
        <span className="inline-flex items-center gap-1 whitespace-nowrap shrink-0">
          <Zap className="w-3 h-3 text-[var(--accent-amber-text)] shrink-0" />
          <span>转场/爆点音效</span>
        </span>
        <div className="flex items-center gap-1 shrink-0">
          <select
            data-testid="seam-sfx-select"
            aria-label="接缝短音效"
            value={seamSfx}
            onChange={(e) => {
              const nextKind = e.target.value as SeamSfxKind;
              onUpdate({ seamSfxType: nextKind });
              if (nextKind !== "none") previewSeamSfxOnce(nextKind);
            }}
            className="h-6 px-1.5 rounded bg-[var(--bg-surface)] border border-[var(--border-subtle)] text-[11px] text-[var(--text-primary)] min-w-[100px]"
          >
            {SEAM_SFX_OPTIONS.map((opt) => (
              <option key={opt.id} value={opt.id}>
                {opt.label}
              </option>
            ))}
          </select>
          {seamSfx !== "none" && (
            <button
              type="button"
              data-testid="btn-preview-seam-sfx"
              onClick={() => previewSeamSfxOnce(seamSfx)}
              title="即时试听该转场短音效"
              className="aivora-pressable h-6 px-1.5 rounded bg-[var(--bg-surface)] hover:bg-[var(--bg-hover)] border border-[var(--border-subtle)] text-[10px] text-[var(--accent-amber-text)] cursor-pointer"
            >
              试听
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
