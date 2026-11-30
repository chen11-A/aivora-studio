import { useState } from "react";
import { AudioWaveform, Clock, FileUp, RotateCcw } from "lucide-react";
import type { Shot, ShotTimedCue } from "@shared/types/domain";
import { getDesktopClient } from "../../lib/desktop-client";
import { useStudioStore } from "../../store/useStudioStore";

/**
 * Compact subtitle timing inspector panel:
 * - Fine-tune active shot's subtitle `[startSec, endSec]` with 0.1s precision
 * - One-click local FFmpeg `silencedetect` auto-alignment ("按配音对齐", 0-token)
 * - One-click external `.srt` import mapped to episode shots ("导入 SRT")
 */
export function ShotSubtitleTimingControls(props: {
  projectId: string;
  episodeId: string;
  shot: Shot;
  shotDurationSec: number;
  hasSpeechTake: boolean;
  onUpdateCues: (cues: ShotTimedCue[]) => void;
}) {
  const { projectId, episodeId, shot, shotDurationSec, hasSpeechTake, onUpdateCues } = props;
  const showToast = useStudioStore((s) => s.showToast);
  const [busy, setBusy] = useState(false);

  const validCues = (shot.dialogueCues ?? []).filter(
    (c) => c.text.trim().length > 0 && c.endSec > c.startSec + 0.02,
  );
  const hasTimedCues = validCues.length > 0;
  const text = (shot.subtitle || shot.dialogue).trim();
  const maxDur = Math.max(0.2, shotDurationSec);
  const curStart = hasTimedCues ? Number(Math.max(0, Math.min(maxDur - 0.1, validCues[0]!.startSec)).toFixed(1)) : 0;
  const curEnd = hasTimedCues
    ? Number(Math.max(curStart + 0.1, Math.min(maxDur, validCues[validCues.length - 1]!.endSec)).toFixed(1))
    : Number(maxDur.toFixed(1));

  const applyBounds = (nextStart: number, nextEnd: number) => {
    if (!text) return;
    const s = Number(Math.max(0, Math.min(maxDur - 0.2, nextStart)).toFixed(2));
    const e = Number(Math.max(s + 0.2, Math.min(maxDur, nextEnd)).toFixed(2));
    onUpdateCues([{ startSec: s, endSec: e, text }]);
  };

  const handleAutoAlign = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const res = await getDesktopClient().autoAlignShotSubtitles({ projectId, shotId: shot.id });
      if (res.ok && res.workspace) {
        useStudioStore.setState({ workspace: res.workspace });
      }
      showToast(res.message);
    } finally {
      setBusy(false);
    }
  };

  const handleImportSrt = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const res = await getDesktopClient().importEpisodeSrtSubtitles({ projectId, episodeId });
      if (res.ok && res.workspace) {
        useStudioStore.setState({ workspace: res.workspace });
      }
      showToast(res.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      data-testid="shot-subtitle-timing-controls"
      className="rounded-xl p-2.5 bg-[var(--bg-inset)] border border-[var(--border-subtle)] flex flex-col gap-2 text-[11px]"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-[var(--text-secondary)] flex items-center gap-1.5 font-medium truncate">
          <Clock className="w-3.5 h-3.5 text-[var(--accent-amber-text)] shrink-0" />
          <span className="truncate">
            字幕时间戳{hasTimedCues ? ` · ${curStart.toFixed(1)}s~${curEnd.toFixed(1)}s` : " · 整镜铺满"}
          </span>
        </span>
        {hasTimedCues && (
          <button
            type="button"
            data-testid="btn-reset-subtitle-cues"
            onClick={() => onUpdateCues([])}
            className="aivora-pressable text-[10px] text-[var(--accent-primary-text)] hover:underline inline-flex items-center gap-0.5 shrink-0 cursor-pointer"
          >
            <RotateCcw className="w-2.5 h-2.5" />
            <span>铺满</span>
          </button>
        )}
      </div>

      {text && (
        <div className="grid grid-cols-2 gap-2 items-center">
          <label className="flex items-center gap-1 min-w-0 text-[var(--text-muted)]">
            <span className="whitespace-nowrap shrink-0">出现</span>
            <input
              type="number"
              data-testid="subtitle-cue-start-input"
              min={0}
              max={Number(Math.max(0, maxDur - 0.2).toFixed(1))}
              step={0.1}
              value={curStart}
              onChange={(e) => applyBounds(Number(e.target.value) || 0, curEnd)}
              className="w-full min-w-0 h-6 px-1.5 rounded bg-[var(--bg-surface)] border border-[var(--border-subtle)] text-[var(--text-primary)] tabular-nums text-[11px]"
            />
          </label>
          <label className="flex items-center gap-1 min-w-0 text-[var(--text-muted)]">
            <span className="whitespace-nowrap shrink-0">结束</span>
            <input
              type="number"
              data-testid="subtitle-cue-end-input"
              min={0.2}
              max={Number(maxDur.toFixed(1))}
              step={0.1}
              value={curEnd}
              onChange={(e) => applyBounds(curStart, Number(e.target.value) || maxDur)}
              className="w-full min-w-0 h-6 px-1.5 rounded bg-[var(--bg-surface)] border border-[var(--border-subtle)] text-[var(--text-primary)] tabular-nums text-[11px]"
            />
          </label>
        </div>
      )}

      <div className="grid grid-cols-2 gap-1.5">
        <button
          type="button"
          data-testid="btn-auto-align-subtitles"
          disabled={busy || !text || !hasSpeechTake}
          onClick={() => void handleAutoAlign()}
          title="使用本地 FFmpeg 实测配音静音与开口区间，自动对齐本镜字幕时间戳（0 费用）"
          className="aivora-pressable h-7 px-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:bg-[var(--bg-hover)] disabled:opacity-45 text-[var(--text-primary)] text-[10px] font-medium inline-flex items-center justify-center gap-1 cursor-pointer disabled:cursor-not-allowed"
        >
          <AudioWaveform className="w-3 h-3 text-amber-400 shrink-0" />
          <span className="truncate">按配音对齐</span>
        </button>
        <button
          type="button"
          data-testid="btn-import-srt-subtitles"
          disabled={busy}
          onClick={() => void handleImportSrt()}
          title="导入外部 .srt 时间戳文件（如 Whisper / 剪映导出），自动按时间映射至本集各镜"
          className="aivora-pressable h-7 px-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:bg-[var(--bg-hover)] disabled:opacity-45 text-[var(--text-primary)] text-[10px] font-medium inline-flex items-center justify-center gap-1 cursor-pointer disabled:cursor-not-allowed"
        >
          <FileUp className="w-3 h-3 text-sky-400 shrink-0" />
          <span className="truncate">导入 SRT</span>
        </button>
      </div>
    </div>
  );
}
