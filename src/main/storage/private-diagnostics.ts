import type { SqliteDriver } from "./sqlite-driver";

const suspect = /(?:\bbearer\s+[a-z0-9._+\/=~-]{6,}|\b(?:sk-|xai-|aivora_mcp_|AIza)[a-z0-9._-]{10,}|\b(?:x-api-key|api[_-]?key|secondary[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|authorization|password|x-amz-signature|x-goog-signature)["']?\s*[:=]\s*["']?[^\s"',}&]{4,}|[?&](?:key|sig|token)=[^\s&"]+|-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----|https?:\/\/[^/\s]+@)/i;

export function safeDiagnostic(message: string) {
  return suspect.test(message) ? "服务响应可能含凭据，已隐藏。请核对原任务状态。" : message;
}

export function assertPortableDiagnostics(db: SqliteDriver) {
  if (db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name IN ('provider_configs','oauth_accounts')"))
    throw new Error("工程快照包含账号数据，已阻止导出。");
  const columns = db.all<{ name: string }>("PRAGMA table_info(jobs)").map(c => c.name);
  const fields = ["error_message", "provider_snapshot", "remote_task_id"].filter(c => columns.includes(c));
  if (!fields.length) return;
  for (let offset = 0; ; offset += 100) {
    const rows = db.all<Record<string, unknown>>("SELECT " + fields.join(",") + " FROM jobs LIMIT 100 OFFSET ?", offset);
    if (rows.some(row => fields.some(key => suspect.test(String(row[key] ?? "")))))
      throw new Error("任务记录疑含凭据，已阻止导出。请核对服务地址与历史诊断。");
    if (rows.length < 100) break;
  }
}
