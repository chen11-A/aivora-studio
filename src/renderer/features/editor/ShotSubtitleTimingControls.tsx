import { captureWorkspaceReply } from "../../store/studio-session";
import { useState } from "react";
import { AudioWaveform, Clock, FileUp, RotateCcw } from "lucide-react";
import type { EpisodeSubtitleCue, Shot, ShotTimedCue } from "@shared/types/domain";
import { getDesktopClient } from "../../lib/desktop-client";
import { useEditHistoryStore } from "../../store/useEditHistoryStore";
import { useStudioStore } from "../../store/useStudioStore";

/**
 * Compact subtitle timing inspector panel:
 * - In Episode SRT mode (`episodeSubtitleCues.length > 0`): fine-tunes the active cross-shot cue's
 *   exact episode-global `[startSec, endSec]` and supports clearing back to per-shot subtitles.
 * - In Per-Shot mode: fine-tunes shot-local `[startSec, endSec]` with 0.1s precision + 1-click
 *   local FFmpeg `silencedetect` auto-alignment ("按配音对齐", 0-token).
 * - Always supports 1-click external `.srt` import preserving cross-shot timestamps ("导入 SRT").
 */
export function ShotSubtitleTimingControls(props: {
  projectId: string;
  episodeId: string;
  shot: Shot;
  shotDurationSec: number;
  shotStartSec?: number;
  episodeDurationSec?: number;
  playheadSec?: number;
  activeEpisodeCueIdx?: number;
  hasSpeechTake: boolean;
  episodeSubtitleCues?: EpisodeSubtitleCue[];
  onUpdateCues: (cues: ShotTimedCue[]) => void;
  onUpdateEpisodeCues?: (cues: EpisodeSubtitleCue[], label?: string) => void;
}) {
  const reply = captureWorkspaceReply();
  const {
    projectId,
    episodeId,
    shot,
    shotDurationSec,
    shotStartSec = 0,
    episodeDurationSec = shotDurationSec,
    playheadSec = 0,
    activeEpisodeCueIdx,
    hasSpeechTake,
    episodeSubtitleCues = [],
    onUpdateCues,
    onUpdateEpisodeCues,
  } = props;
  const showToast = useStudioStore((s) => s.showToast);
  const [busy, setBusy] = useState(false);

  const validEpCues = episodeSubtitleCues.filter(
    (c) => c.text.trim().length > 0 && c.endSec > c.startSec + 0.02,
  );
  const isEpisodeSrtMode = validEpCues.length > 0;

  const activeEpIdx = isEpisodeSrtMode
    ? (() => {
        if (
          activeEpisodeCueIdx !== undefined &&
          activeEpisodeCueIdx >= 0 &&
          activeEpisodeCueIdx < validEpCues.length
        ) {
          return activeEpisodeCueIdx;
        }
        const byPlayhead = validEpCues.findIndex(
          (c) => playheadSec >= c.startSec && playheadSec <= c.endSec,
        );
        if (byPlayhead >= 0) return byPlayhead;
        const shotEnd = shotStartSec + shotDurationSec;
        const byShot = validEpCues.findIndex(
          (c) => Math.min(shotEnd, c.endSec) - Math.max(shotStartSec, c.startSec) >= 0.05,
        );
        return byShot >= 0 ? byShot : 0;
      })()
    : -1;
  const activeEpCue = activeEpIdx >= 0 ? validEpCues[activeEpIdx]! : null;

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

  const applyShotBounds = (nextStart: number, nextEnd: number) => {
    if (!text) return;
    const s = Number(Math.max(0, Math.min(maxDur - 0.2, nextStart)).toFixed(2));
    const e = Number(Math.max(s + 0.2, Math.min(maxDur, nextEnd)).toFixed(2));
    onUpdateCues([{ startSec: s, endSec: e, text }]);
  };

  const applyEpisodeBounds = (nextStart: number, nextEnd: number) => {
    if (!activeEpCue || activeEpIdx < 0 || !onUpdateEpisodeCues) return;
    const epMax = Math.max(0.5, episodeDurationSec, activeEpCue.endSec);
    const s = Number(Math.max(0, Math.min(epMax - 0.2, nextStart)).toFixed(2));
    const e = Number(Math.max(s + 0.2, Math.min(epMax, nextEnd)).toFixed(2));
    const nextList = validEpCues.map((c, idx) =>
      idx === activeEpIdx ? { ...c, startSec: s, endSec: e } : c,
    );
    onUpdateEpisodeCues(nextList, "微调整集 SRT 时间");
  };

  const handleAutoAlign = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const res = await getDesktopClient().autoAlignShotSubtitles({ projectId, shotId: shot.id });
      if (res.ok && res.workspace) {
        if (!reply.apply(res.workspace)) return;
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
      const prevEpisode = useStudioStore.getState().workspace?.episodes.find((e) => e.id === episodeId);
      const prevCues = structuredClone(prevEpisode?.subtitleCues ?? validEpCues);
      const res = await getDesktopClient().importEpisodeSrtSubtitles({ projectId, episodeId });
      if (res.ok && res.workspace) {
        const nextEp = res.workspace.episodes.find((e) => e.id === episodeId);
        useEditHistoryStore.getState().recordEpisodeSubtitleCues({
          projectId,
          episodeId,
          before: prevCues,
          after: nextEp?.subtitleCues ?? [],
          beforeCutDigest: prevEpisode?.subtitleCutDigest ?? null,
          afterCutDigest: nextEp?.subtitleCutDigest ?? null,
          label: "导入整集 SRT 字幕",
        });
        if (!reply.apply(res.workspace)) return;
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
          <Clock
            className={`w-3.5 h-3.5 shrink-0 ${isEpisodeSrtMode ? "text-[var(--track-srt-border)]" : "text-[var(--accent-amber-text)]"}`}
          />
          <span className="truncate">
            {isEpisodeSrtMode
              ? `整集 SRT 轨 · ${validEpCues.length} 条`
              : `字幕时间戳${hasTimedCues ? ` · ${curStart.toFixed(1)}s~${curEnd.toFixed(1)}s` : " · 整镜铺满"}`}
          </span>
        </span>
        {isEpisodeSrtMode && onUpdateEpisodeCues ? (
          <button
            type="button"
            data-testid="btn-clear-episode-srt"
            onClick={() => onUpdateEpisodeCues([], "切回按镜字幕")}
            className="aivora-pressable text-[10px] text-[var(--accent-primary-text)] hover:underline inline-flex items-center gap-0.5 shrink-0 cursor-pointer font-medium"
          >
            <RotateCcw className="w-2.5 h-2.5" />
            <span>切回按镜</span>
          </button>
        ) : (
          hasTimedCues && (
            <button
              type="button"
              data-testid="btn-reset-subtitle-cues"
              onClick={() => onUpdateCues([])}
              className="aivora-pressable text-[10px] text-[var(--accent-primary-text)] hover:underline inline-flex items-center gap-0.5 shrink-0 cursor-pointer"
            >
              <RotateCcw className="w-2.5 h-2.5" />
              <span>铺满</span>
            </button>
          )
        )}
      </div>

      {isEpisodeSrtMode && activeEpCue ? (
        <>
          <div className="text-[10px] text-[var(--track-srt-text)] font-medium truncate" title={activeEpCue.text}>
            #{activeEpIdx + 1} · {activeEpCue.text}
          </div>
          <div className="grid grid-cols-2 gap-2 items-center">
            <label className="flex items-center gap-1 min-w-0 text-[var(--text-muted)]">
              <span className="whitespace-nowrap shrink-0">出现</span>
              <input
                type="number"
                data-testid="episode-srt-start-input"
                min={0}
                max={Number(Math.max(0, Math.max(episodeDurationSec, activeEpCue.endSec) - 0.2).toFixed(1))}
                step={0.1}
                value={Number(activeEpCue.startSec.toFixed(1))}
                onChange={(e) => applyEpisodeBounds(Number(e.target.value) || 0, activeEpCue.endSec)}
                className="w-full min-w-0 h-6 px-1.5 rounded bg-[var(--bg-surface)] border border-sky-400/40 text-[var(--text-primary)] tabular-nums text-[11px]"
              />
            </label>
            <label className="flex items-center gap-1 min-w-0 text-[var(--text-muted)]">
              <span className="whitespace-nowrap shrink-0">结束</span>
              <input
                type="number"
                data-testid="episode-srt-end-input"
                min={0.2}
                max={Number(Math.max(episodeDurationSec, activeEpCue.endSec).toFixed(1))}
                step={0.1}
                value={Number(activeEpCue.endSec.toFixed(1))}
                onChange={(e) =>
                  applyEpisodeBounds(activeEpCue.startSec, Number(e.target.value) || activeEpCue.endSec)
                }
                className="w-full min-w-0 h-6 px-1.5 rounded bg-[var(--bg-surface)] border border-sky-400/40 text-[var(--text-primary)] tabular-nums text-[11px]"
              />
            </label>
          </div>
        </>
      ) : (
        text && (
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
                onChange={(e) => applyShotBounds(Number(e.target.value) || 0, curEnd)}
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
                onChange={(e) => applyShotBounds(curStart, Number(e.target.value) || maxDur)}
                className="w-full min-w-0 h-6 px-1.5 rounded bg-[var(--bg-surface)] border border-[var(--border-subtle)] text-[var(--text-primary)] tabular-nums text-[11px]"
              />
            </label>
          </div>
        )
      )}

      <div className="grid grid-cols-2 gap-1.5">
        <button
          type="button"
          data-testid="btn-auto-align-subtitles"
          disabled={busy || isEpisodeSrtMode || !text || !hasSpeechTake}
          onClick={() => void handleAutoAlign()}
          title={
            isEpisodeSrtMode
              ? "当前使用整集 SRT 轨；如需按单镜配音对齐，请先点「切回按镜」"
              : "使用本地 FFmpeg 实测配音静音与开口区间，自动对齐本镜字幕时间戳（0 费用）"
          }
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
          title="导入外部 .srt 时间戳文件，完整保留整集时间轴（支持跨镜连续显示，不截断、不重播）"
          className="aivora-pressable h-7 px-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:bg-[var(--bg-hover)] disabled:opacity-45 text-[var(--text-primary)] text-[10px] font-medium inline-flex items-center justify-center gap-1 cursor-pointer disabled:cursor-not-allowed"
        >
          <FileUp className="w-3 h-3 text-sky-400 shrink-0" />
          <span className="truncate">导入 SRT</span>
        </button>
      </div>
    </div>
  );
}
