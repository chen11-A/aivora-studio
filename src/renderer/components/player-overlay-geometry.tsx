export type SafeZonePreset =
  | "off"
  | "9:16_tiktok"
  | "9:16_shorts"
  | "9:16_reels"
  | "16:9_broadcast";

export type SafeZoneRegion = {
  id: string;
  label: string;
  kind: "avoid" | "safe";
  topPct: number;
  leftPct: number;
  widthPct: number;
  heightPct: number;
};

export type NormalizedBbox = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export type SpeakerBboxInput = NormalizedBbox | [number, number, number, number];

export type SpeakerBboxOverlayItem = {
  id?: string;
  label: string;
  bbox: SpeakerBboxInput;
  confidence?: number;
  isSpeaking?: boolean;
};

export type AudioSyncStatus = "aligned" | "minor_drift" | "out_of_sync" | "idle";

export type AudioSyncBadgeInfo = {
  status: AudioSyncStatus;
  label: string;
  frameLabel: string | null;
};

export type VerticalPlatformSpec = {
  label: string;
  topPct: number;
  bottomPct: number;
  rightPct: number;
  rightTopPct: number;
  leftSafeMarginPct: number;
};

export const VERTICAL_PLATFORM_SPECS: Record<
  "9:16_tiktok" | "9:16_shorts" | "9:16_reels",
  VerticalPlatformSpec
> = {
  "9:16_tiktok": {
    label: "TikTok",
    topPct: 11,
    bottomPct: 22,
    rightPct: 17,
    rightTopPct: 38,
    leftSafeMarginPct: 4,
  },
  "9:16_shorts": {
    label: "Shorts",
    topPct: 12,
    bottomPct: 24,
    rightPct: 16,
    rightTopPct: 36,
    leftSafeMarginPct: 4,
  },
  "9:16_reels": {
    label: "Reels",
    topPct: 12,
    bottomPct: 23,
    rightPct: 15,
    rightTopPct: 40,
    leftSafeMarginPct: 4,
  },
};

export const SAFE_ZONE_PRESET_LABELS: Record<SafeZonePreset, string> = {
  off: "关闭叠加",
  "9:16_tiktok": "9:16 TikTok",
  "9:16_shorts": "9:16 Shorts",
  "9:16_reels": "9:16 Reels",
  "16:9_broadcast": "16:9 安全框",
};

export function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

export function roundPct(value: number): number {
  return Number(value.toFixed(2));
}

/**
 * Computes normalized percentage safe-zone and exclusion regions for 9:16 vertical platforms
 * (TikTok / YouTube Shorts / Instagram Reels) and 16:9 broadcast action/title frames.
 */
export function computeSafeZoneRegions(preset: SafeZonePreset): SafeZoneRegion[] {
  if (preset === "off") return [];
  if (preset === "16:9_broadcast") {
    return [
      {
        id: "action-safe",
        label: "90% 动作安全框",
        kind: "safe",
        topPct: 5,
        leftPct: 5,
        widthPct: 90,
        heightPct: 90,
      },
      {
        id: "title-safe",
        label: "80% 字幕/标题安全框",
        kind: "safe",
        topPct: 10,
        leftPct: 10,
        widthPct: 80,
        heightPct: 80,
      },
    ];
  }

  const spec = VERTICAL_PLATFORM_SPECS[preset];
  const rightHeightPct = Math.max(0, 100 - spec.rightTopPct - spec.bottomPct);
  const safeHeightPct = Math.max(0, 100 - spec.topPct - spec.bottomPct);
  const safeWidthPct = Math.max(0, 100 - spec.leftSafeMarginPct - spec.rightPct);

  return [
    {
      id: "top-bar-avoid",
      label: `${spec.label} 顶部状态避让`,
      kind: "avoid",
      topPct: 0,
      leftPct: 0,
      widthPct: 100,
      heightPct: spec.topPct,
    },
    {
      id: "right-icons-avoid",
      label: `${spec.label} 右侧图标区`,
      kind: "avoid",
      topPct: spec.rightTopPct,
      leftPct: roundPct(100 - spec.rightPct),
      widthPct: spec.rightPct,
      heightPct: roundPct(rightHeightPct),
    },
    {
      id: "bottom-caption-avoid",
      label: `${spec.label} 底部文案与进度避让`,
      kind: "avoid",
      topPct: roundPct(100 - spec.bottomPct),
      leftPct: 0,
      widthPct: 100,
      heightPct: spec.bottomPct,
    },
    {
      id: "vertical-safe-content",
      label: `${spec.label} 核心安全构图区`,
      kind: "safe",
      topPct: spec.topPct,
      leftPct: spec.leftSafeMarginPct,
      widthPct: roundPct(safeWidthPct),
      heightPct: roundPct(safeHeightPct),
    },
  ];
}

/**
 * Toggles cleanly between 9:16 vertical platform safe zones and 16:9 broadcast safe frames.
 */
export function toggleSafeZoneAspectMode(
  current: SafeZonePreset,
  preferredVertical: "9:16_tiktok" | "9:16_shorts" | "9:16_reels" = "9:16_tiktok",
): SafeZonePreset {
  if (current === "16:9_broadcast") return preferredVertical;
  return "16:9_broadcast";
}

/**
 * Normalizes either `{ x, y, width, height }` or `[x1, y1, x2, y2]` coordinates into clamped [0, 1] space.
 */
export function normalizeSpeakerBbox(raw: SpeakerBboxInput): NormalizedBbox | null {
  let x: number;
  let y: number;
  let width: number;
  let height: number;

  if (Array.isArray(raw)) {
    const [x1, y1, x2, y2] = raw;
    if (![x1, y1, x2, y2].every(Number.isFinite)) return null;
    const nx1 = clampUnit(x1);
    const ny1 = clampUnit(y1);
    const nx2 = clampUnit(x2);
    const ny2 = clampUnit(y2);
    x = Math.min(nx1, nx2);
    y = Math.min(ny1, ny2);
    width = Math.abs(nx2 - nx1);
    height = Math.abs(ny2 - ny1);
  } else {
    if (![raw.x, raw.y, raw.width, raw.height].every(Number.isFinite)) return null;
    x = clampUnit(raw.x);
    y = clampUnit(raw.y);
    width = clampUnit(Math.min(raw.width, 1 - x));
    height = clampUnit(Math.min(raw.height, 1 - y));
  }

  if (width <= 0.001 || height <= 0.001) return null;
  return {
    x: Number(x.toFixed(4)),
    y: Number(y.toFixed(4)),
    width: Number(width.toFixed(4)),
    height: Number(height.toFixed(4)),
  };
}

/**
 * Converts a speaker bbox into clamped percentage CSS positioning and optional pixel coordinates.
 */
export function computeSpeakerBboxStyle(
  raw: SpeakerBboxInput,
  containerSize?: { width: number; height: number },
): {
  normalized: NormalizedBbox;
  leftPct: number;
  topPct: number;
  widthPct: number;
  heightPct: number;
  css: { left: string; top: string; width: string; height: string };
  pixelRect?: { x: number; y: number; width: number; height: number };
} | null {
  const normalized = normalizeSpeakerBbox(raw);
  if (!normalized) return null;

  const leftPct = roundPct(normalized.x * 100);
  const topPct = roundPct(normalized.y * 100);
  const widthPct = roundPct(normalized.width * 100);
  const heightPct = roundPct(normalized.height * 100);

  const pixelRect =
    containerSize && containerSize.width > 0 && containerSize.height > 0
      ? {
          x: Math.round(normalized.x * containerSize.width),
          y: Math.round(normalized.y * containerSize.height),
          width: Math.round(normalized.width * containerSize.width),
          height: Math.round(normalized.height * containerSize.height),
        }
      : undefined;

  return {
    normalized,
    leftPct,
    topPct,
    widthPct,
    heightPct,
    css: {
      left: `${leftPct}%`,
      top: `${topPct}%`,
      width: `${widthPct}%`,
      height: `${heightPct}%`,
    },
    pixelRect,
  };
}

/**
 * Summarizes frame-step telemetry and audio-video alignment drift in milliseconds.
 */
export function computeAudioSyncBadge(input: {
  avDriftMs?: number | null;
  fps?: number;
  currentFrame?: number;
  totalFrames?: number;
  hasSpeech?: boolean;
}): AudioSyncBadgeInfo {
  const fps = input.fps && input.fps > 0 ? Math.round(input.fps) : 24;
  const frameLabel =
    typeof input.currentFrame === "number" && Number.isFinite(input.currentFrame)
      ? typeof input.totalFrames === "number" && Number.isFinite(input.totalFrames) && input.totalFrames > 0
        ? `F ${String(Math.max(0, Math.round(input.currentFrame))).padStart(3, "0")}/${String(Math.round(input.totalFrames)).padStart(3, "0")} · ${fps}fps`
        : `F ${String(Math.max(0, Math.round(input.currentFrame))).padStart(3, "0")} · ${fps}fps`
      : null;

  if (typeof input.avDriftMs !== "number" || !Number.isFinite(input.avDriftMs)) {
    return {
      status: input.hasSpeech ? "aligned" : "idle",
      label: input.hasSpeech ? "音画对齐就绪" : "无对白轨",
      frameLabel,
    };
  }

  const rounded = Math.round(input.avDriftMs);
  const absDrift = Math.abs(rounded);
  const signed = `${rounded >= 0 ? "+" : ""}${rounded}ms`;
  if (absDrift <= 40) {
    return { status: "aligned", label: `音画同步 ${signed}`, frameLabel };
  }
  if (absDrift <= 120) {
    return { status: "minor_drift", label: `音画微偏 ${signed}`, frameLabel };
  }
  return { status: "out_of_sync", label: `音画失步 ${signed}`, frameLabel };
}
