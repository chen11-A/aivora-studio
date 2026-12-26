import { InkProtectionSchema, type InkProtection } from "../../shared/paper-protection";
import type { Take } from "../../shared/types/domain";
import type { SqliteDriver } from "./sqlite-driver";

// Keep the binding through candidate archive/restore and take recreation on undo.
// Each database holds one project. Never transplant a lock based on filename or label.
export function installInkProtection(db: SqliteDriver) {
  db.exec(`CREATE TABLE IF NOT EXISTS take_ink_protection (
    take_id TEXT PRIMARY KEY, shot_id TEXT NOT NULL, media_sha256 TEXT NOT NULL,
    protection_json TEXT NOT NULL
  )`);
}

export function attachInkProtections(db: SqliteDriver, takes: Take[]) {
  if (!db.get("SELECT name FROM sqlite_master WHERE type='table' AND name='take_ink_protection'")) return;
  const byId = new Map(takes.map(t => [t.id, t]));
  for (const row of db.all<{take_id:string;shot_id:string;media_sha256:string;protection_json:string}>(
    "SELECT take_id,shot_id,media_sha256,protection_json FROM take_ink_protection",
  )) {
    const t = byId.get(row.take_id);
    if (!t || t.kind !== "video") continue;
    // null means damaged evidence. Only a missing entry can enter the legacy comparison.
    t.inkProtection = null;
    if (t.shotId !== row.shot_id || t.mediaSha256 !== row.media_sha256) continue;
    try {
      const p = InkProtectionSchema.parse(JSON.parse(row.protection_json));
      if (p.candidateSha === t.mediaSha256 && p.sourceTakeId !== t.id) t.inkProtection = p;
    } catch { /* retain the visible block on this take without breaking the rest of the work */ }
  }
}

// Call inside the same transaction as the new candidate. A duplicate entry is never overwritten.
export function putInkProtection(db: SqliteDriver, shotId: string, protection: InkProtection, takeId?: string) {
  const p = InkProtectionSchema.parse(protection);
  const candidates = db.all<{id:string}>(
    "SELECT id FROM takes WHERE kind='video' AND shot_id=? AND media_sha256=? AND (? IS NULL OR id=?)",
    shotId, p.candidateSha, takeId ?? null, takeId ?? null,
  );
  const target = candidates[0]?.id;
  if (candidates.length !== 1 || !target || target === p.sourceTakeId ||
      !db.get("SELECT id FROM takes WHERE shot_id=? AND kind='video' AND id=? AND media_sha256=?",
        shotId, p.sourceTakeId, p.sourceSha))
    throw Error("视频保护依据与原镜头或候选不一致，未保存。");
  db.run("INSERT INTO take_ink_protection(take_id,shot_id,media_sha256,protection_json) VALUES(?,?,?,?)",
    target, shotId, p.candidateSha, JSON.stringify(p));
}
