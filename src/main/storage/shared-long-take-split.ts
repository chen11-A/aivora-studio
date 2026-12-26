import { guardShotEdit } from "./frozen-edit";
import { randomUUID } from "node:crypto";
import { assertShotUnlocked, isShotLockedInDb } from "./shot-lock-ops";
import { splitShotAtTimeInDb } from "./shot-timeline-ops";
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
  input: { projectId: string; shotId: string; cutPointsSec: number[]; verifiedDurationSec?: number },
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

  if (videoTake.rejected || !videoTake.is_selected || !videoTake.media_path) throw new Error("源视频失效或已被拒绝。");
  if (!db.get("SELECT id FROM episodes WHERE id = ? AND project_id = ?", String(row.episode_id), input.projectId))
    throw new Error("镜头不属于当前作品。");
  const rawDur = Number(input.verifiedDurationSec ?? videoTake.duration_sec ?? 0);
  if (!Number.isFinite(rawDur) || rawDur <= 0) throw new Error("请先核实原片实际时长。");
  const baseIn = Math.max(0, Number(row.trim_in_sec ?? 0));
  const storedOut = Number(row.trim_out_sec ?? 0);
  const baseOut = storedOut > baseIn + 0.1 ? Math.min(storedOut, rawDur || storedOut) : rawDur;
  const effectiveMax = rawDur > 0 ? rawDur : baseOut;

  if (!input.cutPointsSec.every(Number.isFinite)) throw new Error("切点须为有效时间。");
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

  const shotIds = [input.shotId];
  const rate = Number(row.playback_rate ?? 1);
  db.transaction(() => {
    guardShotEdit(db, input.projectId, input.shotId);
    // Existing timeline splitter carries the selected media, speech, subtitle cues, BGM and SFX.
    db.run("UPDATE shots SET trim_out_sec = ? WHERE id = ?", baseOut, input.shotId);
    db.run("UPDATE takes SET duration_sec = ? WHERE id = ?", rawDur, selectedVideoId);
    for (const segment of checked.segments.slice(0, -1)) {
      const shotId = shotIds[shotIds.length - 1]!;
      const part = splitShotAtTimeInDb(db, {
        projectId: input.projectId, shotId, splitOffsetSec: segment.durationSec / rate,
      });
      const actual = db.get<{ trim_out_sec: number }>("SELECT trim_out_sec FROM shots WHERE id = ?", shotId);
      if (!actual || Math.abs(actual.trim_out_sec - segment.trimOutSec) > 0.005)
        throw new Error("当前倍速无法精确匹配指定切点，请调整切点后重试。");
      shotIds.push(part.secondShotId);
    }
    shotIds.forEach((id, index) => {
      const title = index ? String(row.title) + "（切段 " + (index + 1) + "）" : String(row.title);
      db.run("UPDATE shots SET title = ? WHERE id = ?", title, id);
    });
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
    verifiedDurationSec?: number;
    assignments: Array<{ shotId: string; trimInSec: number; trimOutSec: number }>;
  },
): SharedTakeAssignResult {
  const sourceTake = db.get<Record<string, unknown>>(
    `SELECT t.*, s.episode_id FROM takes t JOIN shots s ON s.id = t.shot_id
       JOIN episodes e ON e.id = s.episode_id WHERE t.id = ? AND t.kind = 'video'
       AND t.rejected = 0 AND e.project_id = ?`,
    input.sourceTakeId, input.projectId,
  );
  if (!sourceTake) throw new Error("找不到指定的源视频 Take。");

  if (!sourceTake.media_path) throw new Error("源视频无效。");
  const srcDur = Number(input.verifiedDurationSec ?? sourceTake.duration_sec ?? 0);
  const checked = validateLongTakeCutRanges(srcDur, input.assignments, { allowOverlap: true });
  if (!checked.ok) throw new Error(checked.reason);

  const now = new Date().toISOString();
  const assignedShotIds: string[] = [];
  const skippedLockedShotIds: string[] = [];
  const createdTakeIds: string[] = [];

  db.transaction(() => {
    for (const item of input.assignments) guardShotEdit(db, input.projectId, item.shotId);
    for (const item of input.assignments) {
      const targetShot = db.get<{ id: string }>(`SELECT id FROM shots WHERE id = ? AND episode_id = ?`, item.shotId, String(sourceTake.episode_id));
      if (!targetShot) throw new Error("目标镜头不在当前分集，已取消整批分配。");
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
        srcDur,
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
