import type { EpisodeSubtitleCue } from "../../shared/types/domain";
import type { JianyingSegmentDiff } from "../../shared/types/jianying-roundtrip";

import {
  TIMING_TOLERANCE_MS,
  type RawSegment,
  type RawMaterial,
  toMs,
  extractJianyingTextContent,
  type ShotBaselineWindow,
  type InternalTextMatch,
} from "./jianying-format";

export function diffDraftSubtitles(
  epCues: EpisodeSubtitleCue[], rawTextSegs: RawSegment[], textMaterials: Map<string, RawMaterial>,
  baselineByShotId: Map<string, ShotBaselineWindow>, baselineWindows: ShotBaselineWindow[], diffs: JianyingSegmentDiff[],
) {
  let unmatchedSegments = 0;
  let timingChangedCount = 0, textChangedCount = 0, addedCount = 0, deletedCount = 0;
  // Text / subtitle diff

  const usesEpisodeCues = epCues.length > 0;
  const matchedCueIds = new Set<string>();
  const matchedTextShotIds = new Set<string>();
  const textMatches: InternalTextMatch[] = [];
  const reserved = new Set<string>();
  for (const seg of rawTextSegs) {
    if (typeof seg.aivora_cue_id !== "string" || !seg.aivora_cue_id) continue;
    if (reserved.has(seg.aivora_cue_id)) throw new Error("剪映字幕出现重复条目标识，请先核对草稿。");
    reserved.add(seg.aivora_cue_id);
  }

  for (let i = 0; i < rawTextSegs.length; i += 1) {
    const seg = rawTextSegs[i]!;
    const segId = typeof seg.id === "string" && seg.id ? seg.id : `seg_t_${i}`;
    const afterStartMs = toMs(seg.target_timerange?.start);
    const afterDurationMs = toMs(seg.target_timerange?.duration);
    if (afterStartMs === undefined || afterStartMs < 0 || !afterDurationMs || afterDurationMs < 0) throw new Error("剪映字幕缺少有效的成片时码。");
    const afterText = extractJianyingTextContent(seg, textMaterials);

    if (usesEpisodeCues) {
      const cueById =
        typeof seg.aivora_cue_id === "string"
          ? epCues.find((c) => c.id === seg.aivora_cue_id && !matchedCueIds.has(c.id))
          : undefined;
      // Without an ID, only a unique unchanged window can identify a repeated line.
      const byWindow = seg.aivora_cue_id == null ? epCues.filter(c =>
        !matchedCueIds.has(c.id) && !reserved.has(c.id) &&
        Math.abs(Math.round(c.startSec * 1000) - afterStartMs) <= TIMING_TOLERANCE_MS &&
        Math.abs(Math.round(c.endSec * 1000) - afterStartMs - afterDurationMs) <= TIMING_TOLERANCE_MS) : [];
      const matchedCue = cueById ?? (byWindow.length === 1 ? byWindow[0] : null);
      if (matchedCue) {
        matchedCueIds.add(matchedCue.id);
        const beforeStartMs = Math.round(matchedCue.startSec * 1000);
        const beforeDurationMs = Math.round((matchedCue.endSec - matchedCue.startSec) * 1000);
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
    if (!matchedBase && seg.aivora_shot_id == null) {
      // Without a stable shot ID, only one matching original interval is usable.
      const candidates = baselineWindows.filter(
        (w) =>
          w.subtitleText.length > 0 &&
          !matchedTextShotIds.has(w.shot.id) &&
          Math.abs(afterStartMs - w.startMs) <= TIMING_TOLERANCE_MS &&
          Math.abs(afterStartMs + afterDurationMs - w.startMs - w.durationMs) <= TIMING_TOLERANCE_MS,
      );
      if (candidates.length === 1) matchedBase = candidates[0];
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
          beforeDurationMs: Math.round((cue.endSec - cue.startSec) * 1000),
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

  return { unmatchedSegments, usesEpisodeCues, textMatches, timingChangedCount, textChangedCount, addedCount, deletedCount };
}
