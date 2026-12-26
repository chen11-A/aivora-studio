import type { ProjectWorkspace } from "./domain";

export type JianyingDraftVersionKind = "plaintext_v5_or_earlier" | "encrypted_v6_or_later" | "unknown";

export type JianyingSegmentChangeKind =
  | "unchanged"
  | "timing"
  | "text"
  | "added"
  | "deleted"
  | "reordered";

export type JianyingSegmentDiff = {
  segmentId: string;
  shotId: string | null;
  trackType: "video" | "text" | "audio";
  changeKind: JianyingSegmentChangeKind;
  beforeStartMs?: number;
  beforeDurationMs?: number;
  afterStartMs?: number;
  afterDurationMs?: number;
  beforeText?: string;
  afterText?: string;
  reason?: string;
};

export type JianyingInspectResult = {
  ok: boolean;
  draftDir: string;
  versionKind: JianyingDraftVersionKind;
  encryptedDetected: boolean;
  warningMessage?: string;
  fallbackSuggested: "fcpxml_srt" | null;
  timelineRevision?: string;
  matchedShots: number;
  unmatchedSegments: number;
  diffSummary: {
    timingChangedCount: number;
    textChangedCount: number;
    addedCount: number;
    deletedCount: number;
    reorderedCount: number;
  };
  diffs: JianyingSegmentDiff[];
  message: string;
};

export type JianyingImportApplyInput = {
  projectId: string;
  episodeId: string;
  draftDir: string;
  applyTiming?: boolean;
  applySubtitles?: boolean;
  expectedRevision?: string;
};

export type JianyingImportApplyResult = {
  ok: boolean;
  updatedShotCount: number;
  updatedSubtitleCount: number;
  fallbackUsed?: "fcpxml_srt" | null;
  encryptedDetected?: boolean;
  message: string;
  workspace?: ProjectWorkspace;
};

export type FcpxmlSrtFallbackInput = {
  clip?: { startMs: number; endMs: number };
  projectId: string;
  episodeId: string;
  outputDir?: string;
};

export type FcpxmlSrtFallbackResult = {
  ok: boolean;
  clipSrtPath?: string;
  fcpxmlPath?: string;
  srtPath?: string;
  outputDir?: string;
  message: string;
};

export type QcCheckSeverity = "pass" | "warning" | "fail";

export type QcCheckItem = {
  code: string;
  category: "continuity" | "safe_zone" | "lip_sync" | "luminance" | "loudness" | "compliance";
  severity: QcCheckSeverity;
  shotId?: string | null;
  shotTitle?: string | null;
  summary: string;
  detail?: string;
};

export type EpisodeQcReport = {
  ok: boolean;
  projectId: string;
  episodeId: string;
  generatedAt: string;
  passCount: number;
  warningCount: number;
  failCount: number;
  items: QcCheckItem[];
  message: string;
};
