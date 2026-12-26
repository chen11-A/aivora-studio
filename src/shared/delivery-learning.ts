import type { ProjectWorkspace } from "./types/domain";
import type { AssessedDispatch } from "./production-measures";

// Match a released version by edit record, never infer it from the current selection.
export function publishedUses(ws: ProjectWorkspace) {
  const latest = new Map<string, NonNullable<ProjectWorkspace["deliveryRecords"]>[number]>();
  for (const rec of ws.deliveryRecords ?? []) {
    if (rec.projectId !== ws.project.id || rec.status !== "published" || rec.exportMode !== "formal" ||
        !rec.techQcOk || !rec.contentQcOk || !rec.outputSha256) continue;
    const old = latest.get(rec.episodeId);
    if (!old || old.createdAt < rec.createdAt) latest.set(rec.episodeId, rec);
  }
  const result = new Map<string, {record: string; episodeId: string;
    item: NonNullable<NonNullable<ProjectWorkspace["deliveryRecords"]>[number]["usage"]>[number]}>();
  for (const rec of latest.values()) {
    for (const item of rec.usage ?? []) {
      result.set(item.shotId, { record: rec.id, episodeId: rec.episodeId, item });
    }
  }
  return result;
}

export function measureDelivery(ws: ProjectWorkspace, rows: AssessedDispatch[]) {
  const byJob = new Map<string, typeof ws.takes>();
  const used = publishedUses(ws);
  const targets = new Set<string>();
  const groups = new Map<string, { returned: number; declined: number; passed: number; missing: number;
    generated: number; qualified: number; first: number; firstUsed: number; unknownUse: number; repeated: number }>();
  const declined = new Set<string>();
  for (const take of ws.takes) {
    if (!take.jobId || take.kind !== "video") continue;
    const prior = byJob.get(take.jobId) ?? [];
    prior.push(take);
    byJob.set(take.jobId, prior);
  }
  const modes: Record<string, string> = { first_frame: "首帧", first_last: "首尾", multimodal_ref: "多参考" };
  for (const row of rows) {
    if (row.kind !== "video" || !row.shotId) continue;
    const group = [row.channel, row.modelGroup ?? "未知模型", modes[row.inputMode ?? ""] ?? "输入待核"].join(" · ");
    const g = groups.get(group) ?? { returned: 0, declined: 0, passed: 0, missing: 0, generated: 0,
      qualified: 0, first: 0, firstUsed: 0, unknownUse: 0, repeated: 0 };
    groups.set(group, g);
    const candidates = row.jobId ? byJob.get(row.jobId) : undefined;
    const take = candidates?.length === 1 && candidates[0]?.shotId === row.shotId ? candidates[0] : undefined;
    if (!targets.has(row.shotId)) {
      targets.add(row.shotId);
      const match = used.get(row.shotId);
      const episode = ws.shots.find(s => s.id === row.shotId)?.episodeId;
      if (!match || match.episodeId !== episode || !match.item.hash || !take?.mediaSha256 || row.outcome !== "returned")
        g.unknownUse++;
      else {
        g.first++;
        if (match.item.takeId === take.id && match.item.hash === take.mediaSha256) g.firstUsed++;
      }
    }
    if (row.outcome !== "returned") continue;
    g.returned++;
    if (row.decision === "fail") {
      g.declined++;
      if (declined.has(row.shotId)) g.repeated++;
      declined.add(row.shotId);
    }
    if (row.decision === "pass") g.passed++;
    if (!take?.durationSec) { g.missing++; continue; }
    g.generated += take.durationSec;
    if (row.decision === "pass") g.qualified += take.durationSec;
  }
  return Array.from(groups.entries());
}
