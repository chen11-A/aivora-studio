import type { SqliteDriver } from "./sqlite-driver";
import { z } from "zod";
import { DialogueTurnSchema, type DialogueTurn } from "../../shared/types/v3-production";

export function parseJsonSafe<T>(raw: unknown, fallback: T): T {
  if (!raw || typeof raw !== "string") return fallback;
  try { return JSON.parse(raw) as T; } catch { return fallback; }
}

/** Preserve author-controlled bindings while explicitly keeping cut-specific state separate. */
export function copyShotV3Bindings(
  db: SqliteDriver, source: Record<string, unknown>, targetId: string,
  duplicate: boolean, takeIds: Map<string, string>,
): void {
  // Only local take references move. An upstream shot's sourceTakeId stays upstream.
  function remap(column: string, fields: string[]) {
    const raw = source[column];
    if (!raw) return null;
    const value = JSON.parse(String(raw), (key, id: unknown) => {
      if (!fields.includes(key) || typeof id !== "string" || !id) return id;
      const mapped = takeIds.get(id);
      if (!mapped) {
        if (column === "preserved_native_audio_json") return null;
        throw new Error("镜头关联的素材版本无法映射，请先核对素材。");
      }
      return mapped;
    });
    return JSON.stringify(value);
  }
  db.run(
    `UPDATE shots SET audio_mode = ?, asset_variant_map_json = ?, model_override_json = ?, seam_state_json = ?,
       frame_cadence = ?, visible_text_constraint = ?, spatial_blocking_json = ?, source_anchor = ?,
       shot_spec_json = ?, approval_status = 'draft' WHERE id = ?`,
    (source.audio_mode as string | null) ?? null, (source.asset_variant_map_json as string | null) ?? null,
    (source.model_override_json as string | null) ?? null, remap("seam_state_json", ["targetFrameTakeId"]),
    (source.frame_cadence as string | null) ?? null, (source.visible_text_constraint as string | null) ?? null,
    (source.spatial_blocking_json as string | null) ?? null, (source.source_anchor as string | null) ?? null,
    (source.shot_spec_json as string | null) ?? null, targetId,
  );
  if (duplicate) db.run(
    `UPDATE shots SET dialogue_turns_json = ?, continuity_plan_json = ?, preserved_native_audio_json = ?,
      performance_sheet_json = ? WHERE id = ?`,
    remap("dialogue_turns_json", ["speechTakeId"]), (source.continuity_plan_json as string | null) ?? null,
    remap("preserved_native_audio_json", ["sourceTakeId"]), remap("performance_sheet_json", ["targetFrameTakeId"]), targetId,
  );
}

export function partitionShotTurns(raw: unknown, leftText: string, rightText: string, cues: ReadonlyArray<{ startSec: number; endSec: number }>, splitSec: number): [DialogueTurn[], DialogueTurn[]] {
  if (!raw) return [[], []];
  let turns: DialogueTurn[];
  try { turns = z.array(DialogueTurnSchema).parse(JSON.parse(String(raw))); }
  catch { throw new Error("逐句对白数据无法解析，不能安全切镜"); }
  if (!turns.length) return [[], []];
  if (!cues.length) throw new Error("逐句对白缺少时间标记，请先由作者确认切分位置");
  if (cues.some((cue) => cue.startSec < splitSec - 0.01 && cue.endSec > splitSec + 0.01))
    throw new Error("切点落在对白句内，请先由作者确认");
  if (turns.some((turn) => turn.offsetSec !== undefined || turn.trimEndSec != null))
    throw new Error("逐句对白包含时码，请先由作者确认切分位置");
  const normalize = (text: string) => text.replace(/[\s\p{P}\p{S}]/gu, "");
  const left = normalize(leftText), right = normalize(rightText);
  const boundary = turns.findIndex((_, index) => normalize(turns.slice(0, index + 1).map((turn) => turn.text).join("")) === left);
  const leftCount = left ? boundary + 1 : 0;
  if ((left && boundary < 0) || normalize(turns.slice(leftCount).map((turn) => turn.text).join("")) !== right)
    throw new Error("切点落在对白句内或对白与轮次不一致，请先由作者确认");
  return [turns.slice(0, leftCount), turns.slice(leftCount)];
}

export function writeSplitTurns(db: SqliteDriver, leftId: string, rightId: string, left: DialogueTurn[], right: DialogueTurn[], takeIds: Map<string, string>): void {
  if (!left.length && !right.length) return;
  if (right.some((turn) => turn.speechTakeId && !takeIds.has(turn.speechTakeId)))
    throw new Error("对白引用的声音版本无法映射，不能安全切镜");
  db.run(`UPDATE shots SET dialogue_turns_json = ? WHERE id = ?`, JSON.stringify(left), leftId);
  db.run(`UPDATE shots SET dialogue_turns_json = ? WHERE id = ?`, JSON.stringify(right.map((turn) => ({ ...turn, ...(turn.speechTakeId ? { speechTakeId: takeIds.get(turn.speechTakeId) ?? null } : {}) }))), rightId);
}
