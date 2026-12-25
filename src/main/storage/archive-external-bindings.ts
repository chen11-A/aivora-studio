import type { SqliteDriver } from "./sqlite-driver";

// Restored copies must never inherit a live path into another project's external pack.
function unbind(value: unknown): void {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) { for (const item of value) unbind(item); return; }
  const object = value as Record<string, unknown>;
  if (Array.isArray(object.seamContinuations)) {
    for (const candidate of object.seamContinuations) {
      if (candidate && typeof candidate === "object") {
        const record = candidate as Record<string, unknown>;
        record.packDir = null;
        record.dropDir = null;
      }
    }
  }
  for (const [key, child] of Object.entries(object)) {
    if ((key === "seam_state_json" || key === "performance_sheet_json") && typeof child === "string" && child) {
      let parsed: unknown;
      try { parsed = JSON.parse(child); } catch { throw new Error("撤销快照中的接缝数据损坏，无法安全恢复副本"); }
      unbind(parsed);
      object[key] = JSON.stringify(parsed);
    } else unbind(child);
  }
}

export function unbindRestoredExternalPaths(db: SqliteDriver): void {
  const rows = db.all<{ id: string; seam_state_json: string | null; performance_sheet_json: string | null }>(
    "SELECT id, seam_state_json, performance_sheet_json FROM shots",
  );
  for (const row of rows) {
    const cleaned = [row.seam_state_json, row.performance_sheet_json].map((json) => {
      if (!json) return json;
      let value: unknown;
      try { value = JSON.parse(json); } catch { throw new Error("镜头接缝数据损坏，无法安全恢复副本"); }
      unbind(value);
      return JSON.stringify(value);
    });
    db.run("UPDATE shots SET seam_state_json = ?, performance_sheet_json = ? WHERE id = ?", cleaned[0] ?? null, cleaned[1] ?? null, row.id);
  }
}

export function unbindRestoredSnapshot(snapshot: unknown): void { unbind(snapshot); }
