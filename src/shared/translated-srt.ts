import type { TranslatedCue } from "./types/v3-ipc";

function fmtSrtClock(sec: number): string {
  const ms = Math.max(0, Math.round(sec * 1000));
  return `${String(Math.floor(ms / 3_600_000)).padStart(2, "0")}:${String(Math.floor((ms % 3_600_000) / 60_000)).padStart(2, "0")}:${String(Math.floor((ms % 60_000) / 1000)).padStart(2, "0")},${String(ms % 1000).padStart(3, "0")}`;
}

export function buildTranslatedSrt(cues: TranslatedCue[]): string {
  return cues.map((cue, index) => `${index + 1}\n${fmtSrtClock(cue.startSec!)} --> ${fmtSrtClock(cue.endSec!)}\n${cue.translated}\n`).join("\n");
}
