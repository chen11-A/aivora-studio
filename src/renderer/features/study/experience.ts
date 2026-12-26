import { publishedUses } from "@shared/delivery-learning";
import { mismatch } from "@shared/technique-fit";
import type { ProjectWorkspace, Shot, Take } from "@shared/types/domain";
import { lineageIssue, reusable, type Book, type Card, type Lesson, type Purpose } from "./techniques";

export function observationContext(ws: ProjectWorkspace, shot: Shot, take?: Take): Lesson {
  const rec = take?.mediaSha256 ? publishedUses(ws).get(shot.id) : undefined;
  const span = take && rec && rec.episodeId === shot.episodeId && rec.item.takeId === take?.id &&
    rec.item.hash === take.mediaSha256 ? rec.item : undefined;
  const jobs = take?.jobId ? ws.jobs.filter(j => j.id === take.jobId && j.kind === "video" &&
    j.projectId === ws.project.id && j.shotId === shot.id && j.status === "succeeded") : [];
  const job = jobs.length === 1 ? jobs[0] : undefined;
  let task: Lesson["task"];
  if (job) {
    try {
      const snap = JSON.parse(job.providerSnapshot);
      const label = (v: unknown) => typeof v === "string" && /^[a-zA-Z0-9._:/-]{1,100}$/.test(v) ? v : "";
      const r = snap?.protocol === "gemini-official" ? snap.googleControlReceipt :
        snap?.protocol === "comfy-worker" ? snap.workerReceipt : undefined;
      const digest = (v: unknown) => typeof v === "string" && /^[a-f0-9]{64}$/i.test(v);
      task = {id: job.id, model: label(snap?.modelId), protocol: label(snap?.protocol),
        mode: label(snap?.requestedVideoMode ?? snap?.requestSnapshot?.videoGenMode ?? snap?.videoGenMode),
        input: digest(job.inputSha256) ? job.inputSha256 : "",
        receipt: !!job.remoteTaskId && digest(r?.payload) && digest(r?.prompt)};
    } catch { /* Older snapshots may have no trustworthy task evidence. */ }
  }
  return {kind: "导演方法", scope: "作品", shot: shot.id, episode: shot.episodeId, scene: shot.sceneId,
    scale: shot.scale, move: shot.cameraMove, props: shot.propAssetIds ?? [], people: shot.characterAssetIds,
    blocking: !!shot.spatialBlocking, reason: "未归因", task,
    use: span && rec ? {record: rec.record, from: span.from, to: span.to, start: span.start,
      end: span.end, rate: span.rate, freeze: span.freeze} : undefined};
}

export function canLearn(l: Lesson | undefined, role: Card["role"]) {
  if (!l) return true;
  const compromised = l.reason === "临时占位" || l.reason === "预算妥协" || role === "临时妥协";
  if (compromised) return l.kind === "导演方法" && role === "临时妥协";
  if (l.kind === "模型观察") return Boolean(l.task?.model && l.task.protocol && l.task.input &&
    l.task.mode && l.task.receipt && l.reason !== "输入或交接");
  return true;
}

export function localMatches(book: Book, purpose: Purpose, shot: Shot, now = Date.now()) {
  const skipped: string[] = [];
  const rank = (card: Card) => {
    const l = card.lesson;
    const why = ["同一叙事目的"];
    if (card.purpose !== purpose || lineageIssue(book, card, now)) return;
    if (l) {
      if (l.scope === "本镜" && (l.shot !== shot.id || l.episode !== shot.episodeId)) return;
      if (l.scope === "分集" && l.episode !== shot.episodeId) return;
      if (!canLearn(l, card.role)) return;
      if (l.shot === shot.id) why.push("同镜");
      if (l.scale === shot.scale) why.push("同景别");
      if (l.move === shot.cameraMove) why.push("同运镜");
      if (l.blocking && shot.spatialBlocking) why.push("均有空间调度");
      if (l.people.some(id => shot.characterAssetIds.includes(id))) why.push("同角色");
      if (l.props.some(id => shot.propAssetIds?.includes(id))) why.push("同道具", "可对照物件状态");
    }
    if (card.enabled && reusable(card, now)) {
      const review = book.holdouts?.find(h => h.cardId === card.id && h.episodeId === shot.episodeId &&
        h.sceneId === shot.sceneId && h.shotId === shot.id && h.shotVersion === shot.updatedAt);
      const reason = mismatch(card, shot) ?? (review && review.result !== "新方法" ?
        "本镜方案对照记录为“" + review.result + "”，不推荐此版本。" : undefined);
      if (reason) { skipped.push(reason); return; }
    }
    return {card, why};
  };
  const ranked = book.cards.flatMap(c => {
    const m = rank(c);
    return m ? [m] : [];
  }).sort((a,b) => b.why.length - a.why.length);
  const active = ranked.filter(m => m.card.enabled && reusable(m.card, now));
  const replaced = new Set(active.map(m => m.card.parent).filter(Boolean));
  const best = active.find(m => !replaced.has(m.card.id));
  return {
    skipped: [...new Set(skipped)],
    example: best?.card, reasons: best?.why,
    warning: ranked.find(m => m.card.role === "反例" &&
      (!m.card.lesson || m.card.lesson.kind === "导演方法"))?.card,
    notes: (["本剧偏好", "作品事实", "模型观察"] as const)
      .flatMap(kind => ranked.filter(m => m.card.lesson?.kind === kind && m.card.role !== "尚待验证").slice(0, 1)),
  };
}
