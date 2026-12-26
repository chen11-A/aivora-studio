import type { UpdateShotInput } from "../../shared/types/domain";
import type { SqliteDriver } from "./sqlite-driver";

/**
 * Per-shot lock guard (v3.2 P0-1):
 * Protects approved/satisfied shots from accidental modification, deletion, splitting,
 * batch generation, take-switching, or director re-split overwrites until explicitly unlocked.
 */
export function isShotLockedInDb(db: SqliteDriver, shotId: string): boolean {
  const row = db.get<{ locked?: number | null }>(`SELECT locked FROM shots WHERE id = ?`, shotId);
  return Number(row?.locked ?? 0) === 1;
}

export function assertShotUnlocked(db: SqliteDriver, shotId: string, actionLabel: string): void {
  if (isShotLockedInDb(db, shotId)) {
    throw new Error(`当前镜头已锁定，已阻止${actionLabel}；请先点击解锁后再修改。`);
  }
}

/**
 * Checks whether an `updateShot` patch is allowed when the shot is currently locked:
 * - If the patch explicitly sets `locked: false` (unlocking), allow it (and any accompanying fields).
 * - If the patch ONLY sets `locked: true` (idempotent lock), allow it.
 * - Otherwise throw a clear lock-protection error.
 */
export function assertShotUpdateAllowedWhenLocked(row: Record<string, unknown>, input: UpdateShotInput): void {
  if (Number(row.locked ?? 0) !== 1) return;
  if (input.locked === false) return;
  const changedKeys = Object.entries(input)
    .filter(([k, v]) => k !== "projectId" && k !== "shotId" && v !== undefined)
    .map(([k]) => k);
  if (changedKeys.length === 0 || (changedKeys.length === 1 && changedKeys[0] === "locked")) return;
  throw new Error("当前镜头已锁定，无法修改内容或选版；请先点击解锁后再编辑。");
}
