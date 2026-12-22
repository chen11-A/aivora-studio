import { memo, useMemo } from "react";
import { Music, Volume2 } from "lucide-react";
import type { Asset, EpisodeBgmCue } from "@shared/types/domain";
import type { SegmentLayout } from "./timeline-math";
import { TimelineWaveformCanvas } from "./TimelineWaveformCanvas";
import type { TimelineSegment } from "./useTimelinePlayback";

export const EditorAudioTracks = memo(function EditorAudioTracks(props: {
  projectId: string;
  segments: TimelineSegment[];
  layouts: SegmentLayout[];
  speechMediaByShotId: Map<string, string | null>;
  bgmAsset: Asset | null;
  bgmVolumeDb: number;
  bgmCues: EpisodeBgmCue[];
  musicAssets: Asset[];
  selectedCueId: string | null;
  onSelectBgmCue?: (cueId: string) => void;
}) {
  const {
    projectId,
    segments,
    layouts,
    speechMediaByShotId,
    bgmAsset,
    bgmVolumeDb,
    bgmCues,
    musicAssets,
    selectedCueId,
    onSelectBgmCue,
  } = props;
  const musicById = useMemo(() => new Map(musicAssets.map((a) => [a.id, a])), [musicAssets]);

  return (
    <>
      {/* Dialogue Track */}
      <div className="grid grid-cols-[64px_minmax(0,1fr)] items-center gap-2 h-7">
        <span className="text-[11px] text-[var(--text-secondary)] flex items-center gap-1">
          <Volume2 className="w-3 h-3 text-[var(--accent-success-text)]" /> 对白
        </span>
        <div className="relative h-full">
          {segments.map((seg, idx) => {
            const { shot } = seg;
            const hasDialogue = Boolean(shot.dialogue.trim());
            const speechMediaPath = speechMediaByShotId.get(shot.id) ?? null;
            const hasSpeech = Boolean(speechMediaPath);
            const speakerLabel =
              shot.speakerStatus === "confirmed" ? shot.speaker.trim() || "旁白" : "说话人待确认";
            const label = !hasDialogue
              ? "无对白"
              : `${speakerLabel}${hasSpeech ? "" : " · 未配音"}：${shot.dialogue}`;
            const toneClass = !hasDialogue
              ? "bg-[var(--bg-inset)] border border-dashed border-[var(--border-subtle)] text-[var(--text-muted)]"
              : hasSpeech && shot.speakerStatus === "confirmed"
                ? "bg-[var(--track-dialogue-bg)] border border-[var(--accent-success-border)] text-[var(--accent-success-ink)]"
                : "bg-[var(--accent-amber-soft)] border border-dashed border-[var(--accent-amber-border)] text-[var(--accent-amber-ink)]";
            return (
              <div
                key={shot.id}
                title={label}
                style={{ position: "absolute", left: layouts[idx]!.startX, width: `${layouts[idx]!.width}px` }}
                className={`relative h-full px-2 rounded-md flex items-center overflow-hidden text-[10px] shrink-0 ${toneClass}`}
              >
                {speechMediaPath && (
                  <TimelineWaveformCanvas
                    projectId={projectId}
                    mediaPath={speechMediaPath}
                    widthPx={layouts[idx]!.width}
                    heightPx={26}
                    offsetSec={seg.speechOffsetSec ?? shot.speechOffsetSec ?? 0}
                    spanSec={seg.durationSec}
                    color="#10b981"
                  />
                )}
                <span className="relative z-[1] block truncate min-w-0">{label}</span>
              </div>
            );
          })}
        </div>
      </div>

      {/* BGM Track */}
      <div className="grid grid-cols-[64px_minmax(0,1fr)] items-center gap-2 h-7">
        <span className="text-[11px] text-[var(--text-secondary)] flex items-center gap-1">
          <Music className="w-3 h-3 text-[var(--accent-primary-text)]" /> 配乐
        </span>
        {bgmCues.length > 0 && layouts.length > 0 ? (
          <div className="relative h-full w-full">
            {bgmCues.map((cue, idx) => {
              const sIdx = Math.max(0, Math.min(layouts.length - 1, cue.startShotIndex));
              const eIdx = Math.max(sIdx, Math.min(layouts.length - 1, cue.endShotIndex));
              const leftPx = layouts[sIdx]!.startX;
              const rightPx = layouts[eIdx]!.startX + layouts[eIdx]!.width;
              const widthPx = Math.max(36, rightPx - leftPx);
              const spanSec = Math.max(0.5, layouts[eIdx]!.endSec - layouts[sIdx]!.startSec);
              const asset = cue.assetId ? musicById.get(cue.assetId) : null;
              const isSilent = !cue.assetId || !asset;
              const isSelected = cue.id === selectedCueId;
              const label = isSilent
                ? `🔇 留白静音（镜 ${sIdx + 1}${eIdx > sIdx ? `-${eIdx + 1}` : ""}）`
                : `🎵 ${asset.name.replace(/^内置配乐 · /, "")}${cue.startOffsetSec > 0 ? ` · 起点${cue.startOffsetSec}s` : ""} · ${cue.volumeDb}dB`;
              return (
                <button
                  key={cue.id}
                  type="button"
                  data-testid={`timeline-bgm-cue-${idx}`}
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={() => onSelectBgmCue?.(cue.id)}
                  title={label}
                  style={{ left: `${leftPx}px`, width: `${widthPx}px` }}
                  className={`absolute top-0 bottom-0 px-2 rounded-md border text-left flex items-center overflow-hidden text-[10px] cursor-pointer transition-colors ${
                    isSilent
                      ? isSelected
                        ? "bg-[var(--bg-inset)] border-[var(--accent-primary)] border-dashed text-[var(--text-primary)]"
                        : "bg-[var(--bg-inset)] border-dashed border-[var(--border-strong)] text-[var(--text-muted)]"
                      : isSelected
                        ? "bg-[var(--track-bgm-bg)] border-[var(--accent-primary)] ring-1 ring-[var(--ring-focus)] text-[var(--text-primary)] font-medium"
                        : "bg-[var(--track-bgm-bg)] border-[var(--track-bgm-border)] text-[var(--track-bgm-text)] hover:border-[var(--accent-primary)]"
                  }`}
                >
                  {!isSilent && asset.mediaPath && (
                    <TimelineWaveformCanvas
                      projectId={projectId}
                      mediaPath={asset.mediaPath}
                      widthPx={widthPx}
                      heightPx={26}
                      offsetSec={cue.startOffsetSec}
                      spanSec={spanSec}
                      color="#38bdf8"
                    />
                  )}
                  <span className="relative z-[1] block truncate min-w-0 tabular-nums">{label}</span>
                </button>
              );
            })}
          </div>
        ) : (
          <div className="relative h-full rounded-md bg-[var(--track-bgm-bg)] border border-[var(--track-bgm-border)] px-2.5 flex items-center overflow-hidden text-[10px] text-[var(--track-bgm-text)]">
            {bgmAsset?.mediaPath && (
              <TimelineWaveformCanvas
                projectId={projectId}
                mediaPath={bgmAsset.mediaPath}
                widthPx={Math.max(240, layouts.reduce((acc, l) => Math.max(acc, l.startX + l.width), 0))}
                heightPx={26}
                color="#38bdf8"
              />
            )}
            <span className="relative z-[1] block truncate min-w-0 tabular-nums">
              {bgmAsset
                ? `背景配乐：${bgmAsset.name} · ${bgmVolumeDb} dB（对白段自动压低 8 dB）`
                : "未选用配乐（在右侧「声音」页可一键铺设按场配乐或内置配乐）"}
            </span>
          </div>
        )}
      </div>
    </>
  );
});
