import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { resolveActiveVisualTake, resolveEffectiveSpeechTake, resolveShotTrimWindow } from "../../shared/media-selection";
import { computeEpisodeExportSnapshotDigest } from "../../shared/studio-truth";
import type { EpisodeSubtitleCue, Shot } from "../../shared/types/domain";
import type {
  FcpxmlSrtFallbackInput,
  FcpxmlSrtFallbackResult,
  JianyingDraftVersionKind,
  JianyingImportApplyInput,
  JianyingImportApplyResult,
  JianyingInspectResult,
  JianyingSegmentDiff,
} from "../../shared/types/jianying-roundtrip";
import { readWorkspaceFromDb } from "../storage/project-reader";
import type { SqliteDriver } from "../storage/sqlite-driver";

const US_PER_MS = 1_000;
const US_PER_SEC = 1_000_000;
const TIMING_TOLERANCE_MS = 50;

type RawTimerange = { start?: unknown; duration?: unknown };
type RawSegment = Record<string, unknown> & {
  id?: unknown;
  material_id?: unknown;
  target_timerange?: RawTimerange;
  source_timerange?: RawTimerange;
  aivora_shot_id?: unknown;
  aivora_cue_id?: unknown;
  text?: unknown;
};
type RawTrack = { id?: unknown; type?: unknown; segments?: unknown };
type RawMaterial = Record<string, unknown> & {
  id?: unknown;
  type?: unknown;
  path?: unknown;
  material_name?: unknown;
  name?: unknown;
  content?: unknown;
  aivora_shot_id?: unknown;
};
type RawDraftContent = Record<string, unknown> & {
  id?: unknown;
  name?: unknown;
  tracks?: unknown;
  materials?: {
    videos?: unknown;
    audios?: unknown;
    texts?: unknown;
  };
  aivora_meta?: { projectId?: unknown; episodeId?: unknown };
};

type ParsedDraftDetection =
  | { kind: "plaintext_v5_or_earlier"; draft: RawDraftContent }
  | { kind: "encrypted_v6_or_later"; reason: string }
  | { kind: "unknown"; reason: string };

function parseMajorVersion(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw)) return Math.floor(raw);
  if (typeof raw !== "string") return null;
  const m = /(\d+)\.\d+/.exec(raw.trim());
  if (!m) return null;
  const major = Number(m[1]);
  return Number.isFinite(major) ? major : null;
}

function hasBinaryOrCipherBytes(buf: Buffer): boolean {
  if (buf.length === 0) return false;
  if (buf.includes(0)) return true;
  let controlCount = 0;
  const sampleLen = Math.min(buf.length, 4096);
  for (let i = 0; i < sampleLen; i += 1) {
    const b = buf[i]!;
    if (b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d) {
      controlCount += 1;
    }
  }
  return controlCount > Math.max(2, Math.floor(sampleLen * 0.02));
}

/**
 * Strictly detects whether a Jianying draft is plaintext JSON (v5.9 or earlier)
 * or encrypted / binary / v6+ format. Never attempts decryption or cipher parsing.
 */
function detectJianyingDraftFormat(draftDir: string): ParsedDraftDetection {
  if (!draftDir || !existsSync(draftDir)) {
    return { kind: "unknown", reason: "指定的剪映草稿目录不存在" };
  }

  const encCandidate = [
    path.join(draftDir, "draft_content.json.enc"),
    path.join(draftDir, "draft_content.enc"),
  ].find((p) => existsSync(p));
  const contentPath = path.join(draftDir, "draft_content.json");

  if (!existsSync(contentPath)) {
    if (encCandidate) {
      return {
        kind: "encrypted_v6_or_later",
        reason: "检测到加密草稿文件（draft_content.json.enc）",
      };
    }
    return { kind: "unknown", reason: "草稿目录中缺少 draft_content.json" };
  }

  let meta: Record<string, unknown> | null = null;
  const metaPath = path.join(draftDir, "draft_meta_info.json");
  if (existsSync(metaPath)) {
    try {
      const metaBuf = readFileSync(metaPath);
      if (hasBinaryOrCipherBytes(metaBuf)) {
        return { kind: "encrypted_v6_or_later", reason: "draft_meta_info.json 为二进制或密文载荷" };
      }
      const parsedMeta = JSON.parse(metaBuf.toString("utf8").replace(/^\uFEFF/, "")) as unknown;
      if (parsedMeta && typeof parsedMeta === "object" && !Array.isArray(parsedMeta)) {
        meta = parsedMeta as Record<string, unknown>;
      }
    } catch {
      return { kind: "encrypted_v6_or_later", reason: "draft_meta_info.json 非明文 JSON，疑似加密格式" };
    }
  }

  if (
    meta &&
    (meta.is_encrypted === true ||
      meta.encrypted === true ||
      (typeof meta.draft_encrypt_version === "number" && meta.draft_encrypt_version > 0))
  ) {
    return { kind: "encrypted_v6_or_later", reason: "draft_meta_info.json 标记草稿已加密" };
  }

  const buf = readFileSync(contentPath);
  if (buf.length === 0) {
    return { kind: "unknown", reason: "draft_content.json 文件为空" };
  }
  if (hasBinaryOrCipherBytes(buf)) {
    return { kind: "encrypted_v6_or_later", reason: "draft_content.json 包含二进制或加密头部载荷" };
  }

  const text = buf.toString("utf8").replace(/^\uFEFF/, "").trim();
  if (!text.startsWith("{")) {
    return {
      kind: "encrypted_v6_or_later",
      reason: "draft_content.json 非明文 JSON 对象（疑似新版剪映 Base64/密文载荷）",
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {
      kind: "encrypted_v6_or_later",
      reason: "draft_content.json 无法作为明文 JSON 解析，疑似加密草稿",
    };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { kind: "unknown", reason: "draft_content.json 结构无效" };
  }

  const obj = parsed as RawDraftContent;
  const metaVer =
    parseMajorVersion(meta?.draft_app_version) ??
    parseMajorVersion(meta?.app_version) ??
    parseMajorVersion(obj.app_version) ??
    parseMajorVersion(obj.version);

  const hasCipherWrapper =
    obj.is_encrypted === true ||
    obj.encrypted === true ||
    typeof obj.cipher_text === "string" ||
    typeof obj.ciphertext === "string" ||
    typeof obj.encrypt_type === "string" ||
    typeof obj.draft_encrypt_version === "number" ||
    (!Array.isArray(obj.tracks) && typeof obj.payload === "string");

  if (hasCipherWrapper || (metaVer !== null && metaVer >= 6 && !Array.isArray(obj.tracks))) {
    return {
      kind: "encrypted_v6_or_later",
      reason:
        metaVer !== null && metaVer >= 6
          ? `检测到剪映 ${metaVer}.x 加密草稿结构`
          : "检测到草稿加密标记或密文包装字段",
    };
  }

  if (!Array.isArray(obj.tracks)) {
    return { kind: "unknown", reason: "draft_content.json 缺少有效的 tracks 轨道数组" };
  }

  return { kind: "plaintext_v5_or_earlier", draft: obj };
}

function toMs(usOrRaw: unknown): number | undefined {
  const num = Number(usOrRaw);
  if (!Number.isFinite(num) || num < 0) return undefined;
  return Math.round(num / US_PER_MS);
}

function extractJianyingTextContent(
  segment: RawSegment,
  textMaterials: Map<string, RawMaterial>,
): string {
  if (typeof segment.text === "string" && segment.text.trim()) {
    return segment.text.trim();
  }
  const matId = typeof segment.material_id === "string" ? segment.material_id : "";
  const mat = textMaterials.get(matId);
  if (!mat) return "";
  if (typeof mat.content === "string") {
    const trimmed = mat.content.trim();
    if (trimmed.startsWith("{")) {
      try {
        const inner = JSON.parse(trimmed) as { text?: unknown };
        if (typeof inner.text === "string") return inner.text.trim();
      } catch {
        // Fallback to raw content if not valid JSON
      }
    }
    return trimmed;
  }
  if (typeof mat.name === "string") return mat.name.trim();
  return "";
}

type ShotBaselineWindow = {
  shot: Shot;
  orderIndex: number;
  startMs: number;
  durationMs: number;
  srcStartMs: number;
  srcDurationMs: number;
  subtitleText: string;
};

function computeBaselineShotWindows(
  orderedShots: Shot[],
): ShotBaselineWindow[] {
  const out: ShotBaselineWindow[] = [];
  let cursorUs = 0;
  for (let idx = 0; idx < orderedShots.length; idx += 1) {
    const shot = orderedShots[idx]!;
    const win = resolveShotTrimWindow(shot);
    const targetDurSec = Math.max(0.5, win.effectiveDurationSec);
    const targetDurUs = Math.round(targetDurSec * US_PER_SEC);
    const srcStartUs = Math.round(win.trimInSec * US_PER_SEC);
    const srcDurUs = Math.round(win.sourceDurationSec * US_PER_SEC);
    const shotStartUs = cursorUs;
    const shotEndUs = shotStartUs + targetDurUs;

    out.push({
      shot,
      orderIndex: idx,
      startMs: Math.round(shotStartUs / US_PER_MS),
      durationMs: Math.round(targetDurUs / US_PER_MS),
      srcStartMs: Math.round(srcStartUs / US_PER_MS),
      srcDurationMs: Math.round(srcDurUs / US_PER_MS),
      subtitleText: (shot.subtitle || shot.dialogue || "").trim(),
    });

    const isDissolveToNext = idx < orderedShots.length - 1 && shot.seamTransitionType === "dissolve";
    const overlapUs = isDissolveToNext
      ? Math.min(
          Math.round(targetDurUs * 0.45),
          Math.round(Math.max(0.3, Math.min(0.8, shot.seamTransitionSec ?? 0.5)) * US_PER_SEC),
        )
      : 0;
    cursorUs = Math.max(shotStartUs + 100_000, shotEndUs - overlapUs);
  }
  return out;
}

type InternalVideoMatch = {
  segmentId: string;
  shot: Shot | null;
  afterStartMs: number;
  afterDurationMs: number;
  afterSrcStartMs?: number;
  afterSrcDurationMs?: number;
};

type InternalTextMatch = {
  segmentId: string;
  shotId: string | null;
  cueId: string | null;
  afterStartMs: number;
  afterDurationMs: number;
  afterText: string;
};

function inspectInternal(params: {
  db: SqliteDriver;
  projectDir: string;
  projectId: string;
  episodeId: string;
  draftDir: string;
}): {
  result: JianyingInspectResult;
  videoMatches: InternalVideoMatch[];
  textMatches: InternalTextMatch[];
  usesEpisodeCues: boolean;
} {
  const { db, projectDir, projectId, episodeId, draftDir } = params;
  const workspace = readWorkspaceFromDb(db, projectId, projectDir);
  const episode = workspace.episodes.find((e) => e.id === episodeId);
  if (!episode) {
    throw new Error("分集不存在");
  }

  const detection = detectJianyingDraftFormat(draftDir);
  if (detection.kind === "encrypted_v6_or_later") {
    return {
      result: {
        ok: false,
        draftDir,
        versionKind: "encrypted_v6_or_later",
        encryptedDetected: true,
        warningMessage: `检测到新版剪映加密草稿（>= 6.0）：${detection.reason}。本系统严守零解密合规红线，绝不逆向或绕过加密。`,
        fallbackSuggested: "fcpxml_srt",
        matchedShots: 0,
        unmatchedSegments: 0,
        diffSummary: {
          timingChangedCount: 0,
          textChangedCount: 0,
          addedCount: 0,
          deletedCount: 0,
          reorderedCount: 0,
        },
        diffs: [],
        message: "检测到新版剪映加密草稿（>= 6.0），已拦截解析；请改用 FCPXML + SRT 标准化导出进行互操作。",
      },
      videoMatches: [],
      textMatches: [],
      usesEpisodeCues: false,
    };
  }

  if (detection.kind === "unknown") {
    return {
      result: {
        ok: false,
        draftDir,
        versionKind: "unknown" satisfies JianyingDraftVersionKind,
        encryptedDetected: false,
        fallbackSuggested: "fcpxml_srt",
        matchedShots: 0,
        unmatchedSegments: 0,
        diffSummary: {
          timingChangedCount: 0,
          textChangedCount: 0,
          addedCount: 0,
          deletedCount: 0,
          reorderedCount: 0,
        },
        diffs: [],
        message: detection.reason,
      },
      videoMatches: [],
      textMatches: [],
      usesEpisodeCues: false,
    };
  }

  const draft = detection.draft;
  const timelineRevision = computeEpisodeExportSnapshotDigest(workspace, episodeId);
  const orderedShots = workspace.shots
    .filter((s) => s.episodeId === episodeId)
    .sort((a, b) => a.orderIndex - b.orderIndex);
  const baselineWindows = computeBaselineShotWindows(orderedShots);
  const baselineByShotId = new Map(baselineWindows.map((w) => [w.shot.id, w]));

  const shotByTitle = new Map<string, Shot>();
  const duplicateTitles = new Set<string>();
  for (const s of orderedShots) {
    if (shotByTitle.has(s.title)) duplicateTitles.add(s.title);
    else shotByTitle.set(s.title, s);
  }
  for (const dup of duplicateTitles) shotByTitle.delete(dup);

  const shotByMediaBasename = new Map<string, Shot>();
  const duplicateBasenames = new Set<string>();
  for (const s of orderedShots) {
    const take = resolveActiveVisualTake(s, workspace.takes);
    if (!take?.mediaPath) continue;
    const base = path.basename(take.mediaPath);
    if (shotByMediaBasename.has(base)) duplicateBasenames.add(base);
    else shotByMediaBasename.set(base, s);
  }
  for (const dup of duplicateBasenames) shotByMediaBasename.delete(dup);

  const videoMaterials = new Map<string, RawMaterial>();
  if (Array.isArray(draft.materials?.videos)) {
    for (const item of draft.materials.videos) {
      if (item && typeof item === "object") {
        const m = item as RawMaterial;
        if (typeof m.id === "string") videoMaterials.set(m.id, m);
      }
    }
  }
  const textMaterials = new Map<string, RawMaterial>();
  if (Array.isArray(draft.materials?.texts)) {
    for (const item of draft.materials.texts) {
      if (item && typeof item === "object") {
        const m = item as RawMaterial;
        if (typeof m.id === "string") textMaterials.set(m.id, m);
      }
    }
  }

  const tracks = (draft.tracks as RawTrack[]).filter((t) => t && typeof t === "object");
  const rawVideoSegs = tracks
    .filter((t) => t.type === "video" && Array.isArray(t.segments))
    .flatMap((t) => t.segments as RawSegment[])
    .filter((s) => s && typeof s === "object")
    .sort((a, b) => (toMs(a.target_timerange?.start) ?? 0) - (toMs(b.target_timerange?.start) ?? 0));

  const rawTextSegs = tracks
    .filter((t) => t.type === "text" && Array.isArray(t.segments))
    .flatMap((t) => t.segments as RawSegment[])
    .filter((s) => s && typeof s === "object")
    .sort((a, b) => (toMs(a.target_timerange?.start) ?? 0) - (toMs(b.target_timerange?.start) ?? 0));

  const matchedShotIds = new Set<string>();
  const videoMatches: InternalVideoMatch[] = [];

  for (let i = 0; i < rawVideoSegs.length; i += 1) {
    const seg = rawVideoSegs[i]!;
    const segId = typeof seg.id === "string" && seg.id ? seg.id : `seg_v_${i}`;
    const matId = typeof seg.material_id === "string" ? seg.material_id : "";
    const mat = videoMaterials.get(matId);
    const afterStartMs = toMs(seg.target_timerange?.start) ?? 0;
    const afterDurationMs = toMs(seg.target_timerange?.duration) ?? 0;
    const afterSrcStartMs = toMs(seg.source_timerange?.start);
    const afterSrcDurationMs = toMs(seg.source_timerange?.duration);

    let matched: Shot | null = null;
    const directShotId =
      typeof seg.aivora_shot_id === "string"
        ? seg.aivora_shot_id
        : typeof mat?.aivora_shot_id === "string"
          ? mat.aivora_shot_id
          : null;
    if (directShotId && baselineByShotId.has(directShotId) && !matchedShotIds.has(directShotId)) {
      matched = baselineByShotId.get(directShotId)!.shot;
    } else if (typeof mat?.material_name === "string" && shotByTitle.has(mat.material_name)) {
      const candidate = shotByTitle.get(mat.material_name)!;
      if (!matchedShotIds.has(candidate.id)) matched = candidate;
    } else if (typeof mat?.path === "string" && mat.path) {
      const base = path.basename(mat.path);
      const candidate = shotByMediaBasename.get(base);
      if (candidate && !matchedShotIds.has(candidate.id)) matched = candidate;
    }

    if (matched) matchedShotIds.add(matched.id);
    videoMatches.push({
      segmentId: segId,
      shot: matched,
      afterStartMs,
      afterDurationMs,
      afterSrcStartMs,
      afterSrcDurationMs,
    });
  }

  // Detect relative order changes among matched video shots
  const matchedEntries = videoMatches
    .map((m, draftRank) => ({
      m,
      draftRank,
      origRank: m.shot ? baselineByShotId.get(m.shot.id)!.orderIndex : -1,
    }))
    .filter((entry) => entry.m.shot !== null);

  const sortedOrigRanks = [...matchedEntries]
    .map((e) => e.origRank)
    .sort((a, b) => a - b);
  const reorderedShotIds = new Set<string>();
  matchedEntries.forEach((entry, idx) => {
    if (entry.origRank !== sortedOrigRanks[idx]) {
      reorderedShotIds.add(entry.m.shot!.id);
    }
  });

  const diffs: JianyingSegmentDiff[] = [];
  let timingChangedCount = 0;
  let textChangedCount = 0;
  let addedCount = 0;
  let deletedCount = 0;
  let reorderedCount = 0;
  let unmatchedSegments = 0;

  for (const vm of videoMatches) {
    if (!vm.shot) {
      addedCount += 1;
      unmatchedSegments += 1;
      diffs.push({
        segmentId: vm.segmentId,
        shotId: null,
        trackType: "video",
        changeKind: "added",
        afterStartMs: vm.afterStartMs,
        afterDurationMs: vm.afterDurationMs,
        reason: "剪映草稿新增视频片段（未匹配到原分镜）",
      });
      continue;
    }
    const base = baselineByShotId.get(vm.shot.id)!;
    const isReordered = reorderedShotIds.has(vm.shot.id);
    const startDelta = Math.abs(vm.afterStartMs - base.startMs);
    const durDelta = Math.abs(vm.afterDurationMs - base.durationMs);
    const srcStartDelta =
      vm.afterSrcStartMs !== undefined ? Math.abs(vm.afterSrcStartMs - base.srcStartMs) : 0;
    const srcDurDelta =
      vm.afterSrcDurationMs !== undefined ? Math.abs(vm.afterSrcDurationMs - base.srcDurationMs) : 0;
    const hasTimingDiff =
      startDelta > TIMING_TOLERANCE_MS ||
      durDelta > TIMING_TOLERANCE_MS ||
      srcStartDelta > TIMING_TOLERANCE_MS ||
      srcDurDelta > TIMING_TOLERANCE_MS;

    if (isReordered) {
      reorderedCount += 1;
      diffs.push({
        segmentId: vm.segmentId,
        shotId: vm.shot.id,
        trackType: "video",
        changeKind: "reordered",
        beforeStartMs: base.startMs,
        beforeDurationMs: base.durationMs,
        afterStartMs: vm.afterStartMs,
        afterDurationMs: vm.afterDurationMs,
        reason: `镜头顺序由原第 ${base.orderIndex + 1} 位调整`,
      });
    } else if (hasTimingDiff) {
      timingChangedCount += 1;
      diffs.push({
        segmentId: vm.segmentId,
        shotId: vm.shot.id,
        trackType: "video",
        changeKind: "timing",
        beforeStartMs: base.startMs,
        beforeDurationMs: base.durationMs,
        afterStartMs: vm.afterStartMs,
        afterDurationMs: vm.afterDurationMs,
        reason: "剪映草稿调整了镜头时长或入出点",
      });
    } else {
      diffs.push({
        segmentId: vm.segmentId,
        shotId: vm.shot.id,
        trackType: "video",
        changeKind: "unchanged",
        beforeStartMs: base.startMs,
        beforeDurationMs: base.durationMs,
        afterStartMs: vm.afterStartMs,
        afterDurationMs: vm.afterDurationMs,
      });
    }
  }

  for (const base of baselineWindows) {
    if (!matchedShotIds.has(base.shot.id)) {
      deletedCount += 1;
      diffs.push({
        segmentId: `deleted_${base.shot.id}`,
        shotId: base.shot.id,
        trackType: "video",
        changeKind: "deleted",
        beforeStartMs: base.startMs,
        beforeDurationMs: base.durationMs,
        reason: `草稿视频轨中缺失镜头「${base.shot.title}」`,
      });
    }
  }

  // Text / subtitle diff
  const epCues = episode.subtitleCues ?? [];
  const usesEpisodeCues = epCues.length > 0;
  const matchedCueIds = new Set<string>();
  const matchedTextShotIds = new Set<string>();
  const textMatches: InternalTextMatch[] = [];

  for (let i = 0; i < rawTextSegs.length; i += 1) {
    const seg = rawTextSegs[i]!;
    const segId = typeof seg.id === "string" && seg.id ? seg.id : `seg_t_${i}`;
    const afterStartMs = toMs(seg.target_timerange?.start) ?? 0;
    const afterDurationMs = toMs(seg.target_timerange?.duration) ?? 0;
    const afterText = extractJianyingTextContent(seg, textMaterials);

    if (usesEpisodeCues) {
      const cueById =
        typeof seg.aivora_cue_id === "string"
          ? epCues.find((c) => c.id === seg.aivora_cue_id && !matchedCueIds.has(c.id))
          : undefined;
      const cueByPos = !cueById && i < epCues.length && !matchedCueIds.has(epCues[i]!.id) ? epCues[i] : undefined;
      const matchedCue = cueById ?? cueByPos ?? null;
      if (matchedCue) {
        matchedCueIds.add(matchedCue.id);
        const beforeStartMs = Math.round(matchedCue.startSec * 1000);
        const beforeDurationMs = Math.round(Math.max(0.08, matchedCue.endSec - matchedCue.startSec) * 1000);
        const textDiff = afterText !== matchedCue.text.trim();
        const timeDiff =
          Math.abs(afterStartMs - beforeStartMs) > TIMING_TOLERANCE_MS ||
          Math.abs(afterDurationMs - beforeDurationMs) > TIMING_TOLERANCE_MS;
        if (textDiff) {
          textChangedCount += 1;
          diffs.push({
            segmentId: segId,
            shotId: null,
            trackType: "text",
            changeKind: "text",
            beforeStartMs,
            beforeDurationMs,
            afterStartMs,
            afterDurationMs,
            beforeText: matchedCue.text,
            afterText,
            reason: "字幕文本已更新",
          });
        } else if (timeDiff) {
          timingChangedCount += 1;
          diffs.push({
            segmentId: segId,
            shotId: null,
            trackType: "text",
            changeKind: "timing",
            beforeStartMs,
            beforeDurationMs,
            afterStartMs,
            afterDurationMs,
            beforeText: matchedCue.text,
            afterText,
            reason: "字幕时间轴已调整",
          });
        } else {
          diffs.push({
            segmentId: segId,
            shotId: null,
            trackType: "text",
            changeKind: "unchanged",
            beforeStartMs,
            beforeDurationMs,
            afterStartMs,
            afterDurationMs,
            beforeText: matchedCue.text,
            afterText,
          });
        }
        textMatches.push({
          segmentId: segId,
          shotId: null,
          cueId: matchedCue.id,
          afterStartMs,
          afterDurationMs,
          afterText,
        });
      } else {
        addedCount += 1;
        unmatchedSegments += 1;
        diffs.push({
          segmentId: segId,
          shotId: null,
          trackType: "text",
          changeKind: "added",
          afterStartMs,
          afterDurationMs,
          afterText,
          reason: "剪映草稿新增字幕条",
        });
        textMatches.push({
          segmentId: segId,
          shotId: null,
          cueId: null,
          afterStartMs,
          afterDurationMs,
          afterText,
        });
      }
      continue;
    }

    // Per-shot subtitle matching
    let matchedBase: ShotBaselineWindow | undefined;
    if (typeof seg.aivora_shot_id === "string" && baselineByShotId.has(seg.aivora_shot_id)) {
      const candidate = baselineByShotId.get(seg.aivora_shot_id)!;
      if (!matchedTextShotIds.has(candidate.shot.id)) matchedBase = candidate;
    }
    if (!matchedBase) {
      const segCenter = afterStartMs + afterDurationMs / 2;
      matchedBase = baselineWindows.find(
        (w) =>
          w.subtitleText.length > 0 &&
          !matchedTextShotIds.has(w.shot.id) &&
          segCenter >= w.startMs - 200 &&
          segCenter <= w.startMs + w.durationMs + 200,
      );
    }

    if (matchedBase) {
      matchedTextShotIds.add(matchedBase.shot.id);
      const textDiff = afterText !== matchedBase.subtitleText;
      const timeDiff =
        Math.abs(afterStartMs - matchedBase.startMs) > TIMING_TOLERANCE_MS ||
        Math.abs(afterDurationMs - matchedBase.durationMs) > TIMING_TOLERANCE_MS;
      if (textDiff) {
        textChangedCount += 1;
        diffs.push({
          segmentId: segId,
          shotId: matchedBase.shot.id,
          trackType: "text",
          changeKind: "text",
          beforeStartMs: matchedBase.startMs,
          beforeDurationMs: matchedBase.durationMs,
          afterStartMs,
          afterDurationMs,
          beforeText: matchedBase.subtitleText,
          afterText,
          reason: "镜头字幕文案已修改",
        });
      } else if (timeDiff) {
        timingChangedCount += 1;
        diffs.push({
          segmentId: segId,
          shotId: matchedBase.shot.id,
          trackType: "text",
          changeKind: "timing",
          beforeStartMs: matchedBase.startMs,
          beforeDurationMs: matchedBase.durationMs,
          afterStartMs,
          afterDurationMs,
          beforeText: matchedBase.subtitleText,
          afterText,
          reason: "镜头字幕时长已修改",
        });
      } else {
        diffs.push({
          segmentId: segId,
          shotId: matchedBase.shot.id,
          trackType: "text",
          changeKind: "unchanged",
          beforeStartMs: matchedBase.startMs,
          beforeDurationMs: matchedBase.durationMs,
          afterStartMs,
          afterDurationMs,
          beforeText: matchedBase.subtitleText,
          afterText,
        });
      }
      textMatches.push({
        segmentId: segId,
        shotId: matchedBase.shot.id,
        cueId: null,
        afterStartMs,
        afterDurationMs,
        afterText,
      });
    } else {
      addedCount += 1;
      unmatchedSegments += 1;
      diffs.push({
        segmentId: segId,
        shotId: null,
        trackType: "text",
        changeKind: "added",
        afterStartMs,
        afterDurationMs,
        afterText,
        reason: "剪映草稿新增未归属字幕条",
      });
      textMatches.push({
        segmentId: segId,
        shotId: null,
        cueId: null,
        afterStartMs,
        afterDurationMs,
        afterText,
      });
    }
  }

  if (usesEpisodeCues) {
    for (const cue of epCues) {
      if (!matchedCueIds.has(cue.id)) {
        deletedCount += 1;
        diffs.push({
          segmentId: `deleted_cue_${cue.id}`,
          shotId: null,
          trackType: "text",
          changeKind: "deleted",
          beforeStartMs: Math.round(cue.startSec * 1000),
          beforeDurationMs: Math.round(Math.max(0.08, cue.endSec - cue.startSec) * 1000),
          beforeText: cue.text,
          reason: "草稿字幕轨已删除该条字幕",
        });
      }
    }
  } else {
    for (const base of baselineWindows) {
      if (base.subtitleText && !matchedTextShotIds.has(base.shot.id)) {
        deletedCount += 1;
        diffs.push({
          segmentId: `deleted_txt_${base.shot.id}`,
          shotId: base.shot.id,
          trackType: "text",
          changeKind: "deleted",
          beforeStartMs: base.startMs,
          beforeDurationMs: base.durationMs,
          beforeText: base.subtitleText,
          reason: `草稿字幕轨已移除镜头「${base.shot.title}」的字幕`,
        });
      }
    }
  }

  const totalChanges =
    timingChangedCount + textChangedCount + addedCount + deletedCount + reorderedCount;

  return {
    result: {
      ok: true,
      draftDir,
      versionKind: "plaintext_v5_or_earlier",
      encryptedDetected: false,
      fallbackSuggested: null,
      timelineRevision,
      matchedShots: matchedShotIds.size,
      unmatchedSegments,
      diffSummary: {
        timingChangedCount,
        textChangedCount,
        addedCount,
        deletedCount,
        reorderedCount,
      },
      diffs,
      message:
        totalChanges === 0
          ? `明文草稿校验完成（匹配 ${matchedShotIds.size} 镜），与当前工程无时间轴或字幕差异`
          : `明文草稿比对完成：匹配 ${matchedShotIds.size} 镜，发现 ${totalChanges} 处变更（时序 ${timingChangedCount} / 字幕 ${textChangedCount} / 重排 ${reorderedCount} / 新增 ${addedCount} / 删除 ${deletedCount}）`,
    },
    videoMatches,
    textMatches,
    usesEpisodeCues,
  };
}

/**
 * Inspects a Jianying draft directory using strict plaintext vs v6+ encrypted detection.
 * For <= 5.9 plaintext drafts, computes a 3-way diff against the AIVORA episode timeline.
 * For >= 6.0 encrypted drafts, blocks parsing without decryption and recommends FCPXML+SRT.
 */
export function inspectJianyingDraftDiff(params: {
  db: SqliteDriver;
  projectDir: string;
  projectId: string;
  episodeId: string;
  draftDir: string;
}): JianyingInspectResult {
  return inspectInternal(params).result;
}

/**
 * Applies verified <= 5.9 plaintext Jianying draft timing and subtitle diffs back into SQLite
 * inside a single atomic transaction guarded by `expectedRevision`.
 * Rejects >= 6.0 encrypted drafts without attempting decryption.
 */
export function applyJianyingDraftDiff(params: {
  db: SqliteDriver;
  projectDir: string;
  input: JianyingImportApplyInput;
}): JianyingImportApplyResult {
  const { db, projectDir, input } = params;
  const inspected = inspectInternal({
    db,
    projectDir,
    projectId: input.projectId,
    episodeId: input.episodeId,
    draftDir: input.draftDir,
  });

  if (inspected.result.encryptedDetected) {
    return {
      ok: false,
      updatedShotCount: 0,
      updatedSubtitleCount: 0,
      fallbackUsed: "fcpxml_srt",
      encryptedDetected: true,
      message: inspected.result.message,
    };
  }

  if (!inspected.result.ok) {
    return {
      ok: false,
      updatedShotCount: 0,
      updatedSubtitleCount: 0,
      fallbackUsed: null,
      encryptedDetected: false,
      message: inspected.result.message,
    };
  }

  if (input.expectedRevision && input.expectedRevision !== inspected.result.timelineRevision) {
    return {
      ok: false,
      updatedShotCount: 0,
      updatedSubtitleCount: 0,
      fallbackUsed: null,
      encryptedDetected: false,
      message: "工程时间轴版本已变化，请重新对比草稿后再写回。",
    };
  }

  const applyTiming = input.applyTiming ?? true;
  const applySubtitles = input.applySubtitles ?? true;
  let updatedShotCount = 0;
  let updatedSubtitleCount = 0;

  db.transaction(() => {
    const currentWs = readWorkspaceFromDb(db, input.projectId, projectDir);
    const currentRev = computeEpisodeExportSnapshotDigest(currentWs, input.episodeId);
    if (currentRev !== inspected.result.timelineRevision) {
      throw new Error("工程时间轴在写入事务期间发生变化，已中止写回。");
    }

    const now = new Date().toISOString();

    if (applyTiming) {
      for (const vm of inspected.videoMatches) {
        if (!vm.shot) continue;
        const win = resolveShotTrimWindow(vm.shot);
        const beforeDurMs = Math.round(Math.max(0.5, win.effectiveDurationSec) * 1000);
        const beforeTrimInMs = Math.round(win.trimInSec * 1000);
        const beforeTrimOutMs = Math.round(win.trimOutSec * 1000);

        const nextDurSec = Number(Math.max(0.5, Math.min(30, vm.afterDurationMs / 1000)).toFixed(2));
        const nextTrimInSec =
          vm.afterSrcStartMs !== undefined
            ? Number(Math.max(0, vm.afterSrcStartMs / 1000).toFixed(2))
            : vm.shot.trimInSec;
        const srcSpanSec =
          vm.afterSrcDurationMs !== undefined
            ? Math.max(0.5, vm.afterSrcDurationMs / 1000)
            : nextDurSec;
        const nextTrimOutSec = Number((nextTrimInSec + srcSpanSec).toFixed(2));

        const changed =
          Math.abs(vm.afterDurationMs - beforeDurMs) > TIMING_TOLERANCE_MS ||
          Math.abs(Math.round(nextTrimInSec * 1000) - beforeTrimInMs) > TIMING_TOLERANCE_MS ||
          Math.abs(Math.round(nextTrimOutSec * 1000) - beforeTrimOutMs) > TIMING_TOLERANCE_MS;

        if (changed) {
          db.run(
            `UPDATE shots SET duration_sec = ?, trim_in_sec = ?, trim_out_sec = ?, updated_at = ? WHERE id = ? AND episode_id = ?`,
            nextDurSec,
            nextTrimInSec,
            nextTrimOutSec,
            now,
            vm.shot.id,
            input.episodeId,
          );
          updatedShotCount += 1;
        }
      }
    }

    if (applySubtitles) {
      if (inspected.usesEpisodeCues) {
        const ep = currentWs.episodes.find((e) => e.id === input.episodeId);
        const priorCues = ep?.subtitleCues ?? [];
        const priorById = new Map(priorCues.map((c) => [c.id, c]));
        const nextCues: EpisodeSubtitleCue[] = inspected.textMatches
          .filter((tm) => tm.afterText.trim().length > 0)
          .map((tm, idx) => {
            const prev = tm.cueId ? priorById.get(tm.cueId) : undefined;
            const startSec = Number(Math.max(0, tm.afterStartMs / 1000).toFixed(3));
            const endSec = Number(
              Math.max(startSec + 0.08, (tm.afterStartMs + tm.afterDurationMs) / 1000).toFixed(3),
            );
            return {
              id: prev?.id ?? `cue_jy_${idx + 1}`,
              startSec,
              endSec,
              text: tm.afterText.trim(),
              ...(prev?.speaker ? { speaker: prev.speaker } : {}),
            };
          });
        if (JSON.stringify(nextCues) !== JSON.stringify(priorCues)) {
          db.run(
            `UPDATE episodes SET subtitle_cues_json = ?, updated_at = ? WHERE id = ? AND project_id = ?`,
            JSON.stringify(nextCues),
            now,
            input.episodeId,
            input.projectId,
          );
          updatedSubtitleCount += Math.max(1, nextCues.length);
        }
      } else {
        for (const tm of inspected.textMatches) {
          if (!tm.shotId) continue;
          const shot = currentWs.shots.find((s) => s.id === tm.shotId);
          if (!shot) continue;
          const prevSub = (shot.subtitle || shot.dialogue || "").trim();
          const nextSub = tm.afterText.trim();
          if (nextSub !== prevSub) {
            db.run(
              `UPDATE shots SET subtitle = ?, updated_at = ? WHERE id = ? AND episode_id = ?`,
              nextSub,
              now,
              shot.id,
              input.episodeId,
            );
            updatedSubtitleCount += 1;
          }
        }
      }
    }

    if (updatedShotCount > 0 || updatedSubtitleCount > 0) {
      db.run(`UPDATE episodes SET updated_at = ? WHERE id = ?`, now, input.episodeId);
      db.run(`UPDATE projects SET updated_at = ? WHERE id = ?`, now, input.projectId);
    }
  });

  const updatedWorkspace = readWorkspaceFromDb(db, input.projectId, projectDir);
  return {
    ok: true,
    updatedShotCount,
    updatedSubtitleCount,
    fallbackUsed: null,
    encryptedDetected: false,
    message: `已从明文草稿安全写回 ${updatedShotCount} 个镜头时序与 ${updatedSubtitleCount} 条字幕变更。`,
    workspace: updatedWorkspace,
  };
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function formatSrtTimestamp(sec: number): string {
  const totalMs = Math.max(0, Math.round(sec * 1000));
  const hours = Math.floor(totalMs / 3_600_000);
  const minutes = Math.floor(totalMs / 60_000) % 60;
  const seconds = Math.floor(totalMs / 1000) % 60;
  const ms = totalMs % 1000;
  const pad = (n: number, len = 2) => String(n).padStart(len, "0");
  return `${pad(hours)}:${pad(minutes)}:${pad(seconds)},${pad(ms, 3)}`;
}

function toFileUrl(absPath: string): string {
  const normalized = absPath.replaceAll("\\", "/");
  return normalized.startsWith("/") ? `file://${normalized}` : `file:///${normalized}`;
}

/**
 * Generates compliant standard Final Cut Pro XML (.fcpxml) and companion .srt subtitle file
 * for legal, zero-decryption interoperability with Jianying >= 6.0 and external NLEs.
 */
export function exportFcpxmlSrtFallback(params: {
  db: SqliteDriver;
  projectDir: string;
  input: FcpxmlSrtFallbackInput;
}): FcpxmlSrtFallbackResult {
  const { db, projectDir, input } = params;
  const workspace = readWorkspaceFromDb(db, input.projectId, projectDir);
  const episode = workspace.episodes.find((e) => e.id === input.episodeId);
  if (!episode) {
    return { ok: false, message: "分集不存在" };
  }

  const outputDir = input.outputDir?.trim()
    ? path.resolve(input.outputDir)
    : path.join(projectDir, "exports", `fcpxml_${episode.id}`);
  mkdirSync(outputDir, { recursive: true });

  const width = workspace.project.aspectRatio === "9:16" ? 1080 : 1920;
  const height = workspace.project.aspectRatio === "9:16" ? 1920 : 1080;
  const orderedShots = workspace.shots
    .filter((s) => s.episodeId === episode.id)
    .sort((a, b) => a.orderIndex - b.orderIndex);

  const windows = computeBaselineShotWindows(orderedShots);
  const totalDurationSec =
    windows.length > 0
      ? Number(
          Math.max(
            0.5,
            (windows[windows.length - 1]!.startMs + windows[windows.length - 1]!.durationMs) / 1000,
          ).toFixed(3),
        )
      : 0;

  const assetDefs: string[] = [];
  const spineClips: string[] = [];
  const srtEntries: Array<{ startSec: number; endSec: number; text: string }> = [];

  for (let i = 0; i < windows.length; i += 1) {
    const win = windows[i]!;
    const shot = win.shot;
    const offsetSec = (win.startMs / 1000).toFixed(3);
    const durSec = (win.durationMs / 1000).toFixed(3);
    const srcStartSec = (win.srcStartMs / 1000).toFixed(3);
    const visualTake = resolveActiveVisualTake(shot, workspace.takes);
    const speechTake = resolveEffectiveSpeechTake(shot, workspace.takes, workspace.assets).take;

    if (visualTake?.mediaPath) {
      const assetId = `r_vid_${i + 1}`;
      const absMedia = path.resolve(projectDir, visualTake.mediaPath);
      const hasAudio = visualTake.kind === "video" && visualTake.hasAudio !== false ? "1" : "0";
      assetDefs.push(
        `    <asset id="${assetId}" name="${escapeXml(shot.title)}" src="${escapeXml(toFileUrl(absMedia))}" start="0s" duration="${durSec}s" hasVideo="1" hasAudio="${hasAudio}" format="r1"/>`,
      );
      spineClips.push(
        `            <asset-clip ref="${assetId}" offset="${offsetSec}s" name="${escapeXml(shot.title)}" duration="${durSec}s" start="${srcStartSec}s" format="r1"/>`,
      );
    } else {
      spineClips.push(
        `            <gap name="${escapeXml(shot.title)}" offset="${offsetSec}s" duration="${durSec}s" start="0s"/>`,
      );
    }

    if (speechTake?.mediaPath) {
      const audioAssetId = `r_aud_${i + 1}`;
      const absAudio = path.resolve(projectDir, speechTake.mediaPath);
      const speechDurSec = Math.max(0.1, speechTake.durationSec ?? win.durationMs / 1000).toFixed(3);
      assetDefs.push(
        `    <asset id="${audioAssetId}" name="${escapeXml(`${shot.speaker || "配音"} - ${shot.title}`)}" src="${escapeXml(toFileUrl(absAudio))}" start="0s" duration="${speechDurSec}s" hasVideo="0" hasAudio="1"/>`,
      );
    }

    if (!episode.subtitleCues?.length && win.subtitleText) {
      srtEntries.push({
        startSec: win.startMs / 1000,
        endSec: (win.startMs + win.durationMs) / 1000,
        text: win.subtitleText,
      });
    }
  }

  if (episode.subtitleCues && episode.subtitleCues.length > 0) {
    for (const cue of episode.subtitleCues) {
      const text = cue.text.trim();
      if (!text) continue;
      srtEntries.push({
        startSec: Math.max(0, cue.startSec),
        endSec: Math.max(cue.startSec + 0.08, cue.endSec),
        text,
      });
    }
  }

  const safeBase = `${workspace.project.name}_${episode.title}`
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
    .slice(0, 64) || episode.id;
  const fcpxmlPath = path.join(outputDir, `${safeBase}.fcpxml`);
  const srtPath = path.join(outputDir, `${safeBase}.srt`);

  const fcpxml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    "<!DOCTYPE fcpxml>",
    '<fcpxml version="1.10">',
    "  <resources>",
    `    <format id="r1" name="FFVideoFormat1080p30" frameDuration="100/3000s" width="${width}" height="${height}"/>`,
    ...assetDefs,
    "  </resources>",
    "  <library>",
    `    <event name="${escapeXml(workspace.project.name)}">`,
    `      <project name="${escapeXml(episode.title)}">`,
    `        <sequence format="r1" duration="${totalDurationSec.toFixed(3)}s" tcStart="0s" tcFormat="NDF">`,
    "          <spine>",
    ...spineClips,
    "          </spine>",
    "        </sequence>",
    "      </project>",
    "    </event>",
    "  </library>",
    "</fcpxml>",
    "",
  ].join("\n");

  const srtContent = srtEntries
    .map((entry, idx) => {
      return `${idx + 1}\n${formatSrtTimestamp(entry.startSec)} --> ${formatSrtTimestamp(entry.endSec)}\n${entry.text}`;
    })
    .join("\n\n") + (srtEntries.length > 0 ? "\n" : "");

  writeFileSync(fcpxmlPath, fcpxml, "utf8");
  writeFileSync(srtPath, srtContent, "utf8");

  return {
    ok: true,
    fcpxmlPath,
    srtPath,
    outputDir,
    message: `已合规导出标准 FCPXML + SRT 文件（${orderedShots.length} 镜，${srtEntries.length} 条字幕），可直接导入新版剪映或任意 NLE。`,
  };
}
