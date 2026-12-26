import { createHash } from "node:crypto";
import { exchangeCues, type JianyingClock } from "./jianying-clock";
import path from "node:path";
import { resolveActiveVisualTake } from "../../shared/media-selection";
import { computeEpisodeExportSnapshotDigest } from "../../shared/studio-truth";
import type { Shot } from "../../shared/types/domain";
import type { JianyingDraftVersionKind, JianyingInspectResult, JianyingSegmentDiff } from "../../shared/types/jianying-roundtrip";
import { readWorkspaceFromDb } from "../storage/project-reader";
import type { SqliteDriver } from "../storage/sqlite-driver";
import {
  TIMING_TOLERANCE_MS,
  type RawSegment,
  type RawTrack,
  type RawMaterial,
  detectJianyingDraftFormat,
  toMs,
  computeBaselineShotWindows,
  type InternalVideoMatch,
  type InternalTextMatch,
} from "./jianying-format";
import { diffDraftSubtitles } from "./jianying-subtitle-diff";

export function inspectInternal(params: {
  db: SqliteDriver;
  clock?: JianyingClock;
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
  if ((draft.aivora_meta?.projectId !== undefined && draft.aivora_meta.projectId !== projectId) ||
      (draft.aivora_meta?.episodeId !== undefined && draft.aivora_meta.episodeId !== episodeId))
    throw new Error("剪映草稿不属于当前作品或分集，请重新选择。");
  const timelineRevision = createHash("sha256").update(JSON.stringify([
    computeEpisodeExportSnapshotDigest(workspace, episodeId), params.clock?.source, params.clock?.plan.cues,
    params.clock?.plan.shotWindows, draft,
  ])).digest("hex");
  const orderedShots = workspace.shots
    .filter((s) => s.episodeId === episodeId)
    .sort((a, b) => a.orderIndex - b.orderIndex);
  const baselineWindows = computeBaselineShotWindows(orderedShots, params.clock);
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
    const afterStartMs = toMs(seg.target_timerange?.start);
    const afterDurationMs = toMs(seg.target_timerange?.duration);
    const afterSrcStartMs = toMs(seg.source_timerange?.start);
    const afterSrcDurationMs = toMs(seg.source_timerange?.duration);
    if (afterStartMs === undefined || !afterDurationMs || (seg.source_timerange &&
        (afterSrcStartMs === undefined || !afterSrcDurationMs)))
      throw new Error("剪映画面片段缺少有效的源或成片裁窗。");

    let matched: Shot | null = null;
    const directShotId =
      typeof seg.aivora_shot_id === "string"
        ? seg.aivora_shot_id
        : typeof mat?.aivora_shot_id === "string"
          ? mat.aivora_shot_id
          : null;
    if (directShotId && baselineByShotId.has(directShotId) && !matchedShotIds.has(directShotId)) {
      matched = baselineByShotId.get(directShotId)!.shot;
    } else if (directShotId) {
      // An unknown or duplicate ID cannot borrow a different shot by title or file name.
      matched = null;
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
      originalDurationMs: matched ? baselineByShotId.get(matched.id)?.durationMs : undefined,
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
        reason: `成片 ${base.startMs}+${base.durationMs} → ${vm.afterStartMs}+${vm.afterDurationMs} ms。源片 ${base.srcStartMs}+${base.srcDurationMs} → ${vm.afterSrcStartMs ?? "未知"}+${vm.afterSrcDurationMs ?? "未知"} ms。`,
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

  const cueBaseline = params.clock ? exchangeCues(workspace, params.clock.plan) : episode.subtitleCues ?? [];
  const subtitles = diffDraftSubtitles(cueBaseline, rawTextSegs, textMaterials, baselineByShotId, baselineWindows, diffs);
  const { usesEpisodeCues, textMatches } = subtitles;
  unmatchedSegments += subtitles.unmatchedSegments;
  textChangedCount += subtitles.textChangedCount;
  timingChangedCount += subtitles.timingChangedCount;
  addedCount += subtitles.addedCount;
  deletedCount += subtitles.deletedCount;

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
