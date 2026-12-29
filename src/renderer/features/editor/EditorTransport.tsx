import { Pause, Play, RotateCcw } from "lucide-react";
import { fmtTime } from "./editor-time-label";
import type { useTimelinePlayback } from "./useTimelinePlayback";
import type { useEditorActions } from "./useEditorActions";

export function EditorTransport({ playback, actions, synced, hasShot, stepFps, onStepFps, onStep }: {
  playback: ReturnType<typeof useTimelinePlayback>;
  actions: ReturnType<typeof useEditorActions>;
  synced: boolean;
  hasShot: boolean;
  stepFps: number;
  onStepFps: (value: number) => void;
  onStep: (step: number) => void;
}) {
  return (
  <div data-editor-transport="" className="min-h-10 py-1 px-2 sm:px-4 border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] flex flex-wrap items-center gap-x-2 gap-y-1 shrink-0 whitespace-nowrap [&>*]:shrink-0">
    <button type="button" onClick={playback.resetToStart} className="aivora-pressable p-1.5 rounded-md hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] cursor-pointer" title="回到片头">
      <RotateCcw className="w-3.5 h-3.5" />
    </button>
    <button
      type="button" data-testid="editor-play-toggle" disabled={!synced} onClick={playback.togglePlay}
      className="aivora-pressable w-7 h-7 rounded-full bg-[var(--accent-primary)] hover:bg-[var(--accent-primary-hover)] text-white flex items-center justify-center cursor-pointer shadow-sm"
      title={playback.playing ? "暂停预览 (Space / K)" : "连续播放成片 (Space / JKL 穿梭)"}
    >
      <span key={playback.playing ? "pause" : "play"} className="aivora-icon-pop inline-flex">
        {playback.playing ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5 ml-0.5" />}
      </span>
    </button>
    <span className="text-[12px] font-medium text-[var(--text-primary)] tabular-nums" data-testid="editor-timecode">
      {fmtTime(playback.playheadSec)} / {fmtTime(playback.totalSec)}
    </span>
    <button type="button" title="上一帧（逗号）" disabled={!synced} onClick={() => onStep(-1)}>上一帧</button>
    <button type="button" title="下一帧（句号）" disabled={!synced} onClick={() => onStep(1)}>下一帧</button>
    <select aria-label="逐帧审看时基" data-testid="editor-step-fps" title="逗号、句号按此时基步进。仅影响审看，成片仍按输出设置编码。"
      className="bg-[var(--bg-inset)] text-[11px] rounded px-1 h-6"
      value={stepFps} onChange={event => { playback.pause(); onStepFps(Number(event.currentTarget.value)); }}>
      {[24, 25, 30].map(rate => <option key={rate} value={rate}>{rate} fps 审看</option>)}
    </select>
    {playback.seamWindow && (
      <span
        data-testid="active-seam-window-badge"
        className="px-2 py-0.5 rounded-full bg-[var(--accent-primary-soft)] border border-[var(--accent-primary-border)] text-[var(--accent-primary-text)] text-[10px] font-medium tabular-nums"
      >
        看接缝 ±1s ({playback.seamWindow.startSec.toFixed(1)}s–{playback.seamWindow.endSec.toFixed(1)}s)
      </span>
    )}
    {hasShot && (
      <div className="flex items-center gap-1 pl-2 border-l border-[var(--border-subtle)]">
        <button type="button" data-testid="btn-mark-in" onClick={actions.onMarkTrimIn} className="aivora-pressable h-6 px-2 rounded-md bg-[var(--bg-inset)] hover:bg-[var(--bg-hover)] border border-[var(--border-subtle)] text-[10px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer" title="将当前位置设为本镜入点 (快捷键 I)">
          [ 设为入点
        </button>
        <button type="button" data-testid="btn-mark-out" onClick={actions.onMarkTrimOut} className="aivora-pressable h-6 px-2 rounded-md bg-[var(--bg-inset)] hover:bg-[var(--bg-hover)] border border-[var(--border-subtle)] text-[10px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer" title="将当前位置设为本镜出点 (快捷键 O)">
          设为出点 ]
        </button>
      </div>
    )}
  </div>
  );
}
