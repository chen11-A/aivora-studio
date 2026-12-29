import type { FrameRate } from "../timeline";

export interface ImportedVoice {
  readonly assetId: string;
  readonly sourceInTick: number;
  readonly sourceOutTick: number;
}
export interface SubtitleVariant {
  readonly language: string;
  readonly text: string;
  readonly revision: number;
  readonly manual: boolean;
  /** A real imported audio range, not generated or inferred from the text. */
  readonly voice?: ImportedVoice;
}
export interface SubtitleLine {
  readonly id: string;
  readonly beatId: string;
  readonly shotId: string;
  readonly takeId?: string;
  readonly originClipId: string;
  readonly videoAssetId: string;
  readonly sourceInTick: number;
  readonly sourceOutTick: number;
  readonly sourceText: string;
  readonly variants: readonly SubtitleVariant[];
}
export interface WordHighlightApproval {
  readonly lineId: string; readonly language: string; readonly recordId: string; readonly bindingId: string; readonly characterId: string;
}
export interface WordHighlight {
  readonly startTick: number; readonly endTick: number; readonly textStart: number; readonly textEnd: number;
}
export interface SubtitleDocument {
  readonly version: 1;
  readonly language: string;
  readonly lines: readonly SubtitleLine[];
  /** Explicit human approval only; times always rederived from stored ASR evidence. */
  readonly wordHighlightApprovals?: readonly WordHighlightApproval[];
}
export interface TimedText {
  readonly startTick: number;
  readonly endTick: number;
  readonly text: string;
}
export interface SubtitleCue extends TimedText {
  readonly lineId: string;
  readonly clipId: string;
  readonly beatId: string;
  readonly shotId: string;
  readonly language: string;
  readonly sourceInTick: number;
  readonly sourceOutTick: number;
  readonly wordHighlights?: readonly WordHighlight[];
}
export interface SubtitleIssue {
  readonly code: "missing-variant" | "missing-anchor" | "trimmed-cue" | "retimed-cue" | "overlap" | "reading-speed" | "safe-area" | "no-frame";
  readonly lineId: string;
  readonly severity: "warning" | "error";
  readonly message: string;
}
export interface SubtitlePlan {
  readonly language: string;
  /** Exact ordered picture basis; stale plan with equal duration is still rejected. */
  readonly timelineBasis: string;
  readonly frameRate: FrameRate;
  readonly totalTicks: number;
  readonly width: number;
  readonly height: number;
  readonly cues: readonly SubtitleCue[];
  readonly issues: readonly SubtitleIssue[];
}
