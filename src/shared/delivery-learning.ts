import type { ProjectWorkspace } from "./types/domain";
import { reviewContext } from "./candidate-review-context";
import { repairAdvice } from "./repair-triage";
import type { AssessedDispatch } from "./production-measures";

type Delivery = NonNullable<ProjectWorkspace["deliveryRecords"]>[number];

// Publication is the transition recorded by markDeliveryPublished, not the start of rendering.
// A newer warning or ambiguous release must never resurrect an older green cut.
export function latestReleases(ws: ProjectWorkspace) {
  const groups = new Map<string, Delivery[]>();
  for (const rec of ws.deliveryRecords ?? []) {
    if (rec.projectId !== ws.project.id || rec.status !== "published" || rec.exportMode !== "formal") continue;
    const rows = groups.get(rec.episodeId) ?? [];
    rows.push(rec);
    groups.set(rec.episodeId, rows);
  }
  const when = (r: Delivery) => r.updatedAt || r.createdAt;
  return Array.from(groups, ([episodeId, rows]) => {
    const sorted = rows.sort((a, b) => when(a) < when(b) ? 1 : when(a) > when(b) ? -1 : 0);
    const record = sorted[0]!;
    const issue = rows.some(r => !when(r)) ? "缺少发布时间" :
      sorted[1] && when(sorted[1]) === when(record) ? "同一时间有多次正式发布，版本待核" :
      !record.techQcOk || !record.contentQcOk ? "最新交付含告警或缺质检依据" :
      !record.outputSha256 ? "最新交付缺成片摘要" :
      !record.usage?.length ? "最新交付缺剪辑使用记录" :
      new Set(record.usage.map(u => u.shotId)).size !== record.usage.length ? "最新交付有重复镜头记录" : "";
    return { episodeId, record, issue };
  });
}

export function publishedUses(ws: ProjectWorkspace) {
  const result = new Map<string, {record: string; episodeId: string;
    item: NonNullable<NonNullable<ProjectWorkspace["deliveryRecords"]>[number]["usage"]>[number]}>();
  for (const { record: rec, issue } of latestReleases(ws)) {
    if (issue) continue;
    for (const item of rec.usage ?? []) {
      result.set(item.shotId, { record: rec.id, episodeId: rec.episodeId, item });
    }
  }
  return result;
}

export function measureDelivery(ws: ProjectWorkspace, rows: AssessedDispatch[]) {
  const byJob = new Map<string, typeof ws.takes>();
  const used = publishedUses(ws);
  const outputs = new Map(ws.takes.map(t => [t.id,t]));
  const targets = new Set<string>();
  const qualifiedRanges = new Map<string, Array<[number, number]>>();
  const groups = new Map<string, { returned: number; declined: number; passed: number; missing: number;
    attempts: number; costCents: number; pendingCost: number; membership: boolean; incomplete: boolean;
    generated: number; qualified: number; first: number; firstUsed: number; unknownUse: number; repeated: number; sameInput: number; unclassified: number; firstPassed: number; unreviewed: number; usedSeconds: number }>();
  const declined = new Set<string>();
  const incidents = new Map<string, Set<string>>();
  const shots = new Map(ws.shots.map(s => [s.id, s]));
  const jobs = new Map((ws.jobs ?? []).map(j => [j.id, j]));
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
      attempts: 0, costCents: 0, pendingCost: 0, membership: false, incomplete: false,
      qualified: 0, first: 0, firstUsed: 0, unknownUse: 0, repeated: 0, sameInput: 0, unclassified: 0, firstPassed: 0, unreviewed: 0, usedSeconds: 0 };
    groups.set(group, g);
    g.attempts++;
    g.membership ||= row.membership;
    if (row.cents != null && Number.isFinite(row.cents) && row.cents >= 0 && row.outcome !== "pending")
      g.costCents += row.cents;
    else g.pendingCost++;
    if (!row.jobId || !row.modelGroup || !modes[row.inputMode ?? ""] || !row.channel || row.channel === "渠道未注明")
      g.incomplete = true;
    const candidates = row.jobId ? byJob.get(row.jobId) : undefined;
    const take = candidates?.length === 1 && candidates[0]?.shotId === row.shotId ? candidates[0] : undefined;
    if (row.outcome !== "returned") continue;
    const match = used.get(row.shotId);
    const known = match && match.episodeId === shots.get(row.shotId)?.episodeId &&
      match.item.hash && take?.mediaSha256;
    const included = known && match && take && match.item.takeId === take.id && match.item.hash === take.mediaSha256;
    if (!take || !known || row.decision === "unseen") g.incomplete = true;
    const output = match && outputs.get(match.item.takeId);
    if (!output || output.shotId !== row.shotId || output.mediaSha256 !== match?.item.hash ||
        output.providerInfo === "FFmpeg 无损帧级拼接" || output.inkProtection !== undefined) g.incomplete = true;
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
    if (included && row.decision === "pass" && (!take?.durationSec || !match ||
      !Number.isFinite(match.item.from) || !Number.isFinite(match.item.to) ||
      match.item.from < 0 || match.item.to <= match.item.from || match.item.to > take.durationSec + .001)) g.incomplete = true;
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
      const job = row.jobId && jobs.get(row.jobId);
      const shot = shots.get(row.shotId);
      const review = take?.candidateReview;
      const v = review?.verdict;
      const clues = v ? repairAdvice(v.note) : [];
      if (shot && take && v && review?.blocked && review.projectId === ws.project.id &&
          review.shotId === shot.id && review.episodeId === shot.episodeId && review.takeId === take.id &&
          review.mediaSha256 === take.mediaSha256 && job && job.projectId === ws.project.id &&
          job.kind === "video" && job.status === "succeeded" && job.shotId === shot.id &&
          row.modelGroup && row.inputMode && modes[row.inputMode] && row.channel && row.channel !== "渠道未注明" &&
          /^[a-f0-9]{64}$/i.test(job.inputSha256) && clues.length === 1 &&
          reviewContext({projectId: ws.project.id, shot, take}).stamp === v.stamp &&
          v.marks.length === (shot.performanceSheet?.beats.length || 1) &&
          v.marks.filter(m => m === "fail").length === 1) {
        const key = JSON.stringify([shot.id, row.channel, row.modelGroup, row.inputMode,
          job.inputSha256, clues[0]!.kind, v.marks.indexOf("fail")]);
        const seen = incidents.get(key) ?? new Set<string>();
        const hash = review.mediaSha256.toLowerCase();
        if (seen.size && !seen.has(hash)) g.sameInput++;
        seen.add(hash);
        incidents.set(key, seen);
      } else g.unclassified++;
    }
    if (row.decision === "pass") g.passed++;
    if (!take?.durationSec) { g.missing++; continue; }
    g.generated += take.durationSec;
    if (row.decision === "pass") g.qualified += take.durationSec;
  }
  return Array.from(groups.entries());
}
