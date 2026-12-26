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
  const qualifiedRanges = new Map<string, Array<[number, number]>>();
  const groups = new Map<string, { returned: number; declined: number; passed: number; missing: number;
    generated: number; qualified: number; first: number; firstUsed: number; unknownUse: number; repeated: number; firstPassed: number; unreviewed: number; usedSeconds: number }>();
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
      qualified: 0, first: 0, firstUsed: 0, unknownUse: 0, repeated: 0, firstPassed: 0, unreviewed: 0, usedSeconds: 0 };
    groups.set(group, g);
    const candidates = row.jobId ? byJob.get(row.jobId) : undefined;
    const take = candidates?.length === 1 && candidates[0]?.shotId === row.shotId ? candidates[0] : undefined;
    if (row.outcome !== "returned") continue;
    const match = used.get(row.shotId);
    const known = match && match.episodeId === ws.shots.find(s => s.id === row.shotId)?.episodeId &&
      match.item.hash && take?.mediaSha256;
    const included = known && match && take && match.item.takeId === take.id && match.item.hash === take.mediaSha256;
    if (!targets.has(row.shotId) && take?.mediaSha256) {
      targets.add(row.shotId);
      if (!known) g.unknownUse++;
      else {
        g.first++;
        if (included) g.firstUsed++;
        if (row.decision === "pass") g.firstPassed++;
        if (row.decision === "unseen") g.unreviewed++;
      }
    }
    if (included && match && row.decision === "pass" && take?.durationSec) {
      const interval: [number, number] = [Math.max(0, match.item.from), Math.min(take.durationSec, match.item.to)];
      if (interval[1] > interval[0]) {
        const key = JSON.stringify([group, take.mediaSha256]);
        const ranges = qualifiedRanges.get(key) ?? [];
        const merged: Array<[number, number]> = [];
        for (const range of [...ranges, interval].sort((a, b) => a[0] - b[0])) {
          const tail = merged[merged.length - 1];
          if (tail && tail[1] >= range[0]) tail[1] = Math.max(tail[1], range[1]);
          else merged.push([...range]);
        }
        const sum = (a: Array<[number,number]>) => a.reduce((s, r) => s + r[1] - r[0], 0);
        g.usedSeconds += sum(merged) - sum(ranges);
        qualifiedRanges.set(key, merged);
      }
    }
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
