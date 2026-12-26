import { randomUUID } from "node:crypto";
import { assertShotUnlocked, isShotLockedInDb } from "./shot-lock-ops";
import { syncEpisodeShotOrdinalsInDb } from "./shot-mutations";
import type { SqliteDriver } from "./sqlite-driver";

export type LongTakeSegmentRange = {
  trimInSec: number;
  trimOutSec: number;
  durationSec: number;
};

export type MultiCutSplitResult = {
  ok: boolean;
  shotIds: string[];
  segments: LongTakeSegmentRange[];
  message: string;
};

export type SharedTakeAssignResult = {
  ok: boolean;
  assignedShotIds: string[];
  skippedLockedShotIds: string[];
  createdTakeIds: string[];
  message: string;
};

/**
 * Validates that every confirmed cut range lies within the real media duration,
 * has duration >= 0.5s, and does not overlap out-of-order.
 */
export function validateLongTakeCutRanges(
  sourceDurationSec: number,
  ranges: ReadonlyArray<{ trimInSec: number; trimOutSec: number }>,
  options?: { allowOverlap?: boolean },
): { ok: true; segments: LongTakeSegmentRange[] } | { ok: false; reason: string } {
  if (!Number.isFinite(sourceDurationSec) || sourceDurationSec < 1) {
    return { ok: false, reason: "源视频时长不足 1 秒，无法按多切点拆分。" };
  }
  if (ranges.length === 0) {
    return { ok: false, reason: "请至少确认 1 个有效裁切区间。" };
  }
  const segments: LongTakeSegmentRange[] = [];
  for (let i = 0; i < ranges.length; i += 1) {
    const r = ranges[i]!;
    const trimInSec = Number(r.trimInSec.toFixed(3));
    const trimOutSec = Number(r.trimOutSec.toFixed(3));
    if (!Number.isFinite(trimInSec) || !Number.isFinite(trimOutSec)) {
      return { ok: false, reason: `第 ${i + 1} 段裁切时间无效。` };
    }
    if (trimInSec < 0 || trimOutSec > sourceDurationSec + 0.05) {
      return { ok: false, reason: `第 ${i + 1} 段 [${trimInSec}s, ${trimOutSec}s] 超出源视频真实时长（${sourceDurationSec.toFixed(2)}s）。` };
    }
    const durationSec = Number((trimOutSec - trimInSec).toFixed(3));
    if (durationSec < 0.5) {
      return { ok: false, reason: `第 ${i + 1} 段时长仅 ${durationSec.toFixed(2)}s（最短须 ≥ 0.50s）。` };
    }
    if (!options?.allowOverlap && i > 0 && trimInSec < segments[i - 1]!.trimOutSec - 0.005) {
      return { ok: false, reason: `第 ${i + 1} 段起始点早于前一段终点，存在重叠切点。` };
    }
    segments.push({ trimInSec, trimOutSec, durationSec });
  }
  return { ok: true, segments };
}

/**
 * Mode A: Atomically splits a single shot holding a long video take into N consecutive sub-shots
 * at author-confirmed `cutPointsSec`. Every sub-shot references the exact same underlying
 * `media_path` & `media_sha256` (zero disk duplication) with disjoint `[trimInSec, trimOutSec]`.
 */
export function splitShotByMultiCutPointsInDb(
  db: SqliteDriver,
  input: { projectId: string; shotId: string; cutPointsSec: number[] },
): MultiCutSplitResult {
  assertShotUnlocked(db, input.shotId, "多切点拆分长原片");
  const row = db.get<Record<string, unknown>>(`SELECT * FROM shots WHERE id = ?`, input.shotId);
  if (!row) throw new Error("镜头不存在");
  const selectedVideoId = row.selected_video_take_id as string | null;
  if (!selectedVideoId) throw new Error("当前镜头尚未采用视频原片，无法按切点拆分。");

  const videoTake = db.get<Record<string, unknown>>(
    `SELECT * FROM takes WHERE id = ? AND shot_id = ? AND kind = 'video'`,
    selectedVideoId,
    input.shotId,
  );
  if (!videoTake) throw new Error("找不到当前镜头对应的已采用视频 Take。");

  const rawDur = Number(videoTake.duration_sec ?? row.duration_sec ?? 0);
  const baseIn = Math.max(0, Number(row.trim_in_sec ?? 0));
  const storedOut = Number(row.trim_out_sec ?? 0);
  const baseOut = storedOut > baseIn + 0.1 ? Math.min(storedOut, rawDur || storedOut) : rawDur;
  const effectiveMax = rawDur > 0 ? rawDur : baseOut;

  const sortedCuts = [...new Set(input.cutPointsSec.map((c) => Number(c.toFixed(3))))]
    .filter((c) => Number.isFinite(c))
    .sort((a, b) => a - b);
  if (sortedCuts.length === 0) throw new Error("请至少设置 1 个切分时间点。");

  const rawRanges: Array<{ trimInSec: number; trimOutSec: number }> = [];
  let cursor = baseIn;
  for (const cut of sortedCuts) {
    rawRanges.push({ trimInSec: cursor, trimOutSec: cut });
    cursor = cut;
  }
  rawRanges.push({ trimInSec: cursor, trimOutSec: baseOut });

  const checked = validateLongTakeCutRanges(effectiveMax, rawRanges);
  if (!checked.ok) throw new Error(checked.reason);

  const episodeId = String(row.episode_id);
  const existing = db.all<{ id: string }>(
    `SELECT id FROM shots WHERE episode_id = ? ORDER BY order_index ASC, id ASC`,
    episodeId,
  );
  const origIdx = existing.findIndex((s) => s.id === input.shotId);
  if (origIdx < 0) throw new Error("找不到镜头在分集中的排序位置");

  const extraCount = checked.segments.length - 1;
  const now = new Date().toISOString();
  const shotIds: string[] = [input.shotId];

  db.transaction(() => {
    for (let i = existing.length - 1; i > origIdx; i -= 1) {
      db.run(`UPDATE shots SET order_index = ? WHERE id = ?`, i + extraCount, existing[i]!.id);
    }
    const first = checked.segments[0]!;
    db.run(
      `UPDATE shots SET duration_sec = ?, trim_in_sec = ?, trim_out_sec = ?, updated_at = ? WHERE id = ?`,
      first.durationSec, first.trimInSec, first.trimOutSec, now, input.shotId,
    );

    for (let sIdx = 1; sIdx < checked.segments.length; sIdx += 1) {
      const seg = checked.segments[sIdx]!;
      const newShotId = `sh_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
      const newTakeId = `tk_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
      shotIds.push(newShotId);
      const partTitle = `${String(row.title)}（切段 ${sIdx + 1}）`;

      db.run(
        `INSERT INTO shots (
           id, scene_id, episode_id, order_index, title, scale, camera_move, duration_sec,
           trim_in_sec, trim_out_sec, visual_prompt, negative_prompt, dialogue, speech_style,
           speaker, speaker_asset_id, speaker_status, subtitle, video_plan_mode, video_gen_mode,
           native_audio_enabled, color_grade_preset, character_asset_ids_json, prop_asset_ids_json,
           required_ref_asset_ids_json, selected_image_take_id, selected_video_take_id,
           selected_speech_take_id, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', '', '', NULL, 'none', '', ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?)`,
        newShotId, String(row.scene_id), episodeId, origIdx + sIdx, partTitle,
        String(row.scale ?? "中景"), String(row.camera_move ?? "固定"), seg.durationSec,
        seg.trimInSec, seg.trimOutSec, String(row.visual_prompt ?? ""), String(row.negative_prompt ?? ""),
        String(row.video_plan_mode ?? "paid_video"), String(row.video_gen_mode ?? "first_frame"),
        Number(row.native_audio_enabled ?? 1), String(row.color_grade_preset ?? "inherit"),
        String(row.character_asset_ids_json ?? "[]"), String(row.prop_asset_ids_json ?? "[]"),
        String(row.required_ref_asset_ids_json ?? "[]"), now,
      );
      db.run(
        `INSERT INTO takes (
           id, shot_id, kind, version_number, media_path, media_sha256,
           prompt_snapshot, provider_info, is_selected, duration_sec, has_audio, width, height, created_at
         ) VALUES (?, ?, 'video', 1, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`,
        newTakeId, newShotId, String(videoTake.media_path),
        (videoTake.media_sha256 as string | null) ?? null,
        String(videoTake.prompt_snapshot ?? ""),
        `${String(videoTake.provider_info ?? "共享长原片")} [共享长原片 ${seg.trimInSec.toFixed(2)}s–${seg.trimOutSec.toFixed(2)}s]`,
        videoTake.duration_sec === null || videoTake.duration_sec === undefined ? null : Number(videoTake.duration_sec),
        videoTake.has_audio === null || videoTake.has_audio === undefined ? null : Number(videoTake.has_audio),
        videoTake.width === null || videoTake.width === undefined ? null : Number(videoTake.width),
        videoTake.height === null || videoTake.height === undefined ? null : Number(videoTake.height),
        now,
      );
      db.run(`UPDATE shots SET selected_video_take_id = ? WHERE id = ?`, newTakeId, newShotId);
    }

    syncEpisodeShotOrdinalsInDb(db, episodeId);
    db.run(`UPDATE projects SET updated_at = ? WHERE id = ?`, now, input.projectId);
  });

  return {
    ok: true,
    shotIds,
    segments: checked.segments,
    message: `已按 ${sortedCuts.length} 个确认切点将长原片拆分为 ${checked.segments.length} 个子镜（共享同一视频源文件，磁盘零复制）。`,
  };
}

/**
 * Mode B: Distributes confirmed sub-ranges of one master long video take across existing shots
 * strictly as UNSELECTED candidate takes (F04 guard: never overwrites adopted takes; skips locked shots).
 */
export function assignSharedTakeSegmentsToShotsInDb(
  db: SqliteDriver,
  input: {
    projectId: string;
    sourceTakeId: string;
    assignments: Array<{ shotId: string; trimInSec: number; trimOutSec: number }>;
  },
): SharedTakeAssignResult {
  const sourceTake = db.get<Record<string, unknown>>(
    `SELECT * FROM takes WHERE id = ? AND kind = 'video'`,
    input.sourceTakeId,
  );
  if (!sourceTake) throw new Error("找不到指定的源视频 Take。");

  const srcDur = Number(sourceTake.duration_sec ?? 0);
  if (srcDur > 0) {
    const checked = validateLongTakeCutRanges(srcDur, input.assignments, { allowOverlap: true });
    if (!checked.ok) throw new Error(checked.reason);
  } else if (input.assignments.length === 0) {
    throw new Error("请至少选择 1 个目标镜头区间。");
  }

  const now = new Date().toISOString();
  const assignedShotIds: string[] = [];
  const skippedLockedShotIds: string[] = [];
  const createdTakeIds: string[] = [];

  db.transaction(() => {
    for (const item of input.assignments) {
      const targetShot = db.get<{ id: string }>(`SELECT id FROM shots WHERE id = ?`, item.shotId);
      if (!targetShot) continue;
      if (isShotLockedInDb(db, item.shotId)) {
        skippedLockedShotIds.push(item.shotId);
        continue;
      }
      const maxVer =
        db.get<{ v: number | null }>(`SELECT MAX(version_number) AS v FROM takes WHERE shot_id = ? AND kind = 'video'`, item.shotId)?.v ?? 0;
      const newTakeId = `tk_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
      const trimIn = Number(item.trimInSec.toFixed(3));
      const trimOut = Number(item.trimOutSec.toFixed(3));

      db.run(
        `INSERT INTO takes (
           id, shot_id, kind, version_number, media_path, media_sha256,
           prompt_snapshot, provider_info, is_selected, duration_sec, has_audio, width, height, created_at
         ) VALUES (?, ?, 'video', ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`,
        newTakeId, item.shotId, Number(maxVer) + 1, String(sourceTake.media_path),
        (sourceTake.media_sha256 as string | null) ?? null,
        String(sourceTake.prompt_snapshot ?? ""),
        `共享长原片候选 [建议裁切 ${trimIn.toFixed(2)}s–${trimOut.toFixed(2)}s]`,
        sourceTake.duration_sec === null || sourceTake.duration_sec === undefined ? null : Number(sourceTake.duration_sec),
        sourceTake.has_audio === null || sourceTake.has_audio === undefined ? null : Number(sourceTake.has_audio),
        sourceTake.width === null || sourceTake.width === undefined ? null : Number(sourceTake.width),
        sourceTake.height === null || sourceTake.height === undefined ? null : Number(sourceTake.height),
        now,
      );
      assignedShotIds.push(item.shotId);
      createdTakeIds.push(newTakeId);
    }
    db.run(`UPDATE projects SET updated_at = ? WHERE id = ?`, now, input.projectId);
  });

  const skipNote = skippedLockedShotIds.length > 0 ? `，已自动跳过 ${skippedLockedShotIds.length} 个锁定镜头` : "";
  return {
    ok: assignedShotIds.length > 0,
    assignedShotIds,
    skippedLockedShotIds,
    createdTakeIds,
    message:
      assignedShotIds.length > 0
        ? `已将共享长原片分发至 ${assignedShotIds.length} 个镜头作为候选版本（未覆盖任何已采用定稿${skipNote}）。`
        : `未能写入候选版本${skipNote}。`,
  };
}
