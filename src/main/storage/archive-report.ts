import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

export function describeArchiveIssue(issue: { path: string; kind: string }): string {
  const labels: Record<string, string> = { missing: "文件缺失", mismatch: "摘要不符", unverified: "无原始摘要", unreadable: "引用记录无法解析" };
  return `${issue.path}（${labels[issue.kind] ?? "需要核对"}）`;
}

export function readArchiveReport(dir: string): { archiveRecoveryWarnings?: string[]; archiveRescue?: boolean } {
  const file = path.join(dir, ".aivora-backup-report.json");
  if (!existsSync(file)) return {};
  try {
    const report = JSON.parse(readFileSync(file, "utf8")) as { rescue?: unknown; issues?: unknown };
    if (typeof report.rescue !== "boolean" || !Array.isArray(report.issues)) return {};
    const issues = report.issues.filter((item): item is { path: string; kind: string } =>
      item && typeof item.path === "string" && typeof item.kind === "string");
    return { archiveRescue: report.rescue, archiveRecoveryWarnings: issues.map(describeArchiveIssue) };
  } catch { return {}; }
}
