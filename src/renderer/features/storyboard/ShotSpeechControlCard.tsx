import { useEffect, useRef, useState } from "react";
import { Mic, Pause, Play, Volume2 } from "lucide-react";
import type { evaluateShotSpeechStatus } from "@shared/media-selection";
import type { Shot, ShotAudioMode, Take } from "@shared/types/domain";
import { CollapsibleRegion } from "../../components/ui/CollapsibleRegion";
import { useAiGenerationStore } from "../../store/useAiGenerationStore";
import { useStudioStore } from "../../store/useStudioStore";
import { ShotSpeechStyle } from "./ShotSpeechStyle";

const AUDIO_MODE_OPTIONS: ReadonlyArray<{ value: ShotAudioMode; label: string }> = [
  { value: "auto", label: "自动（有配音则静音原片防重影）" },
  { value: "tts_dub", label: "配音覆盖（彻底静音原视频）" },
  { value: "native_dialogue", label: "原生对白直出（用视频自带人声）" },
  { value: "ambient_plus_vo", label: "保留原片环境底声 + 画外音" },
];

export function ShotSpeechControlCard({
  currentShot,
  speechTake,
  speechTakes,
  speechSrc,
  speechStatus,
  measuredSpeechSec,
  recommendedFitSec,
  speechPreviewRef,
}: {
  currentShot: Shot;
  speechTake: Take | null;
  speechTakes: Take[];
  speechSrc: string | null;
  speechStatus: ReturnType<typeof evaluateShotSpeechStatus> | null;
  measuredSpeechSec: number | null;
  recommendedFitSec: number | null;
  speechPreviewRef?: React.RefObject<HTMLAudioElement | null>;
}) {
  const editShot = useStudioStore((s) => s.editShot);
  const importShotTake = useStudioStore((s) => s.importShotTake);
  const selectTake = useStudioStore((s) => s.selectTake);
  const openGenerationConfirm = useAiGenerationStore((s) => s.openGenerationConfirm);

  const [speechPlaying, setSpeechPlaying] = useState(false);
  const fallbackAudioRef = useRef<HTMLAudioElement | null>(null);
  const audioRef = speechPreviewRef ?? fallbackAudioRef;
  const hasDialogueOrSpeech = Boolean(currentShot.dialogue.trim() || speechSrc);
  const audioMode: ShotAudioMode = currentShot.audioMode ?? "auto";

  useEffect(() => {
    setSpeechPlaying(false);
  }, [currentShot.id, speechTake?.id]);

  function toggleSpeechPlay() {
    const el = audioRef.current;
    if (!el || !speechSrc) return;
    if (speechPlaying) {
      el.pause();
      setSpeechPlaying(false);
    } else {
      el.currentTime = 0;
      void el.play().then(() => setSpeechPlaying(true)).catch(() => setSpeechPlaying(false));
    }
  }

  return (
    <>
      <div className="flex items-center justify-between gap-2 text-[11px]">
        <span className="inline-flex items-center gap-1 text-[var(--text-secondary)] shrink-0">
          <Volume2 className="w-3.5 h-3.5 text-[var(--accent-primary-text)]" />
          声画合成策略
        </span>
        <select
          data-testid="shot-audio-mode-select"
          value={audioMode}
          onChange={(e) => void editShot({ shotId: currentShot.id, audioMode: e.target.value as ShotAudioMode })}
          className="aivora-input !py-1 !px-2 !text-[11px] flex-1 min-w-0"
        >
          {AUDIO_MODE_OPTIONS.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </select>
      </div>

      {!hasDialogueOrSpeech && (
        <div className="flex items-center justify-between text-[11px] text-[var(--text-muted)] px-0.5">
          <span>{speechStatus?.label === "已保留环境声" ? "无对白镜头 · 已保留环境声" : "无对白镜头"}</span>
          <button
            type="button"
            onClick={() => void importShotTake(currentShot.id, "speech")}
            className="aivora-pressable text-[var(--accent-primary-text)] hover:underline inline-flex items-center gap-1 cursor-pointer"
          >
            <Mic className="w-3 h-3" />
            <span>导入音频候选</span>
          </button>
          <button type="button" data-testid="import-speech-and-adopt" onClick={() => void importShotTake(currentShot.id, "speech", undefined, true)} className="text-[var(--accent-primary-text)] hover:underline">导入并采用音频</button>
        </div>
      )}

      <CollapsibleRegion open={hasDialogueOrSpeech}>
        <div className="rounded-lg bg-[var(--bg-inset)] border border-[var(--border-subtle)] px-2.5 py-2 flex flex-col gap-1.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 min-w-0">
              {speechSrc ? (
                <button
                  type="button"
                  data-testid="btn-play-speech"
                  onClick={toggleSpeechPlay}
                  className="aivora-pressable h-6 px-2 rounded-md bg-[var(--accent-success-soft)] border border-[var(--accent-success-border)] text-[var(--accent-success-text)] text-[11px] flex items-center gap-1 shrink-0 cursor-pointer tabular-nums"
                >
                  <span key={speechPlaying ? "pause" : "play"} className="aivora-icon-pop inline-flex">
                    {speechPlaying ? <Pause className="w-3 h-3" /> : <Play className="w-3 h-3" />}
                  </span>
                  <span>试听{measuredSpeechSec ? ` ${measuredSpeechSec}s` : ""}</span>
                </button>
              ) : audioMode === "native_dialogue" ? (
                <span className="px-1.5 py-0.5 rounded bg-[var(--accent-success-soft)] border border-[var(--accent-success-border)] text-[10px] text-[var(--accent-success-text)] shrink-0">
                  使用原片对白音轨
                </span>
              ) : speechStatus?.state === "ready" ? (
                <span data-testid="speech-preserved-badge" className="px-1.5 py-0.5 rounded bg-[var(--accent-success-soft)] border border-[var(--accent-success-border)] text-[10px] text-[var(--accent-success-text)] shrink-0">
                  {speechStatus.label}
                </span>
              ) : speechStatus?.state !== "stale" ? (
                <span className="text-[11px] text-[var(--text-muted)] truncate">尚未配音</span>
              ) : null}
              {speechStatus?.state === "stale" && (
                <span
                  data-testid="speech-stale-badge"
                  className="px-1.5 py-0.5 rounded bg-[var(--accent-amber-soft)] border border-[var(--accent-amber-border)] text-[10px] text-[var(--accent-amber-text)] shrink-0"
                >
                  {speechStatus.label}
                </span>
              )}
            </div>
            <div className="flex items-center gap-2 shrink-0">
              {currentShot.dialogue.trim() && (
                <button
                  type="button"
                  onClick={() => void openGenerationConfirm(currentShot.id, "speech")}
                  className="aivora-pressable text-[11px] text-[var(--accent-success-text)] hover:underline cursor-pointer"
                >
                  AI 配音
                </button>
              )}
              <button
                type="button"
                onClick={() => void importShotTake(currentShot.id, "speech")}
                className="aivora-pressable text-[11px] text-[var(--accent-primary-text)] hover:underline flex items-center gap-0.5 cursor-pointer"
              >
                <Mic className="w-3 h-3" />
                <span>导入候选</span>
              </button>
              <button type="button" data-testid="import-speech-and-adopt" onClick={() => void importShotTake(currentShot.id, "speech", undefined, true)} className="text-[11px] text-[var(--accent-primary-text)] hover:underline">导入并采用</button>
            </div>
          </div>
          {currentShot.dialogue.trim() && <ShotSpeechStyle shot={currentShot} status={speechStatus} />}
          {speechSrc && (
            <audio
              ref={audioRef}
              key={speechTake?.id}
              src={speechSrc}
              onPause={() => setSpeechPlaying(false)}
              onEnded={() => setSpeechPlaying(false)}
            />
          )}
          {(speechTakes.length > 1 || speechTakes.some((t) => t.id !== currentShot.selectedSpeechTakeId)) && (
            <div className="flex flex-wrap items-center gap-1 pt-1 border-t border-[var(--border-subtle)]">
              {speechTakes.map((tk) => {
                const adopted = tk.id === currentShot.selectedSpeechTakeId;
                return (
                  <button
                    key={tk.id}
                    type="button"
                    data-testid={`speech-take-pill-${tk.versionNumber}`}
                    onClick={() => void selectTake(currentShot.id, tk.id, "speech")}
                    className={`aivora-pressable h-5 px-1.5 rounded text-[10px] border cursor-pointer tabular-nums ${
                      adopted
                        ? "bg-[var(--accent-success-soft)] border-[var(--accent-success-border)] text-[var(--accent-success-text)] font-medium"
                        : "bg-[var(--accent-amber-soft)] border-[var(--accent-amber-border)] text-[var(--accent-amber-text)]"
                    }`}
                  >
                    配音 v{tk.versionNumber}
                    {tk.durationSec ? ` (${tk.durationSec}s)` : ""}
                    {adopted ? " · 使用中" : " · 点此采用"}
                  </button>
                );
              })}
            </div>
          )}
          {measuredSpeechSec && recommendedFitSec && measuredSpeechSec > currentShot.durationSec + 0.15 && (
            <div className="flex items-center justify-between gap-2 pt-1.5 border-t border-[var(--border-subtle)] text-[11px] text-[var(--accent-amber-text)] tabular-nums">
              <span>配音 {measuredSpeechSec}s 长于镜头 {currentShot.durationSec}s</span>
              <button
                type="button"
                onClick={() => editShot({ shotId: currentShot.id, durationSec: recommendedFitSec })}
                className="aivora-pressable px-2 py-0.5 rounded-md bg-[var(--accent-amber-soft)] border border-[var(--accent-amber-border)] text-[var(--accent-amber-ink)] shrink-0 cursor-pointer font-medium"
              >
                贴合 {recommendedFitSec}s
              </button>
            </div>
          )}
        </div>
      </CollapsibleRegion>
    </>
  );
}
