import type { GenerationPlan } from "../../shared/types/jobs";
import type { SqliteDriver } from "../storage/sqlite-driver";
import type { LockedProviderSnapshot } from "./job-persistence";
import { hashConfinedFile } from "./locked-media-integrity";

type TurnReceipt = {
  turn_id: string; status: string; input_hash: string; ledger_id: string;
  media_path: string | null; media_sha256: string | null;
  charge: string; dispatched: number;
};

function receipts(db: SqliteDriver, project: string, shot: string, approval: string) {
  return db.all<TurnReceipt>(
    `SELECT t.turn_id,t.status,t.input_hash,t.ledger_id,t.media_path,t.media_sha256,
       l.status AS charge, l.dispatched_to_network AS dispatched FROM speech_turn_jobs t
      JOIN budget_ledger l ON l.id=t.ledger_id AND l.project_id=t.project_id AND l.shot_id=t.shot_id
        AND l.input_sha256=t.input_hash AND l.kind='speech'
      WHERE t.project_id=? AND t.shot_id=? AND t.approval_id=? ORDER BY t.turn_id`,
    project, shot, approval);
}

const completed = (r: TurnReceipt) => r.status === "succeeded" && r.dispatched === 1 &&
  (r.charge === "settled" || r.charge === "settled_estimated") && !!r.media_path && !!r.media_sha256;
const retryable = (r: TurnReceipt) => r.charge === "released" &&
  ((r.status === "released" && !r.dispatched) || (r.status === "rejected" && r.dispatched === 1));

export function partialSpeech(db: SqliteDriver, project: string, shot: string, approval: string, count: number) {
  const rows = receipts(db, project, shot, approval);
  return rows.length === count && rows.some(retryable) && rows.every(r => completed(r) || retryable(r));
}

export function speechReuse(db: SqliteDriver, dir: string, plan: GenerationPlan, snap: LockedProviderSnapshot): { approval: string; reuse: TurnReceipt[] } | undefined {
  if (!snap.multiSpeechTurns?.length) return;
  const prior = db.get<{ provider_snapshot: string; status: string }>(
    `SELECT provider_snapshot,status FROM jobs WHERE project_id=? AND shot_id=? AND kind='speech'
      AND input_sha256=? AND (status NOT IN ('failed','cancelled') OR EXISTS (
        SELECT 1 FROM speech_turn_jobs t WHERE t.project_id=jobs.project_id AND t.shot_id=jobs.shot_id
        AND t.approval_id=json_extract(CASE WHEN json_valid(jobs.provider_snapshot) THEN jobs.provider_snapshot END,'$.multiSpeechPlan.planId')))
      ORDER BY rowid DESC LIMIT 1`, plan.projectId, plan.shotId, plan.inputSha256);
  if (!prior || prior.status === "succeeded") return;
  if (prior.status === "running" || prior.status === "unknown") throw new Error("原配音仍在处理或待核实，禁止重新发送。");
  const old = JSON.parse(prior.provider_snapshot) as LockedProviderSnapshot & { multiSpeechPlan?: GenerationPlan };
  const approval = old.multiSpeechPlan?.planId;
  if (!approval) return;
  const rows = receipts(db, plan.projectId, plan.shotId, approval);
  if (rows.length !== snap.multiSpeechTurns.length ||
      snap.multiSpeechTurns.some(turn => !rows.some(row => row.turn_id === turn.id))) {
    throw new Error("原逐句账本缺失或与对白不一致，请先核实，禁止补发。");
  }
  if (rows.every(retryable)) return;
  if (old.billingProject !== plan.projectId || old.credentialGeneration !== snap.credentialGeneration ||
      old.source !== snap.source || old.sourceId !== snap.sourceId || old.baseUrl !== snap.baseUrl ||
      old.protocol !== snap.protocol || old.modelId !== snap.modelId ||
      JSON.stringify(old.multiSpeechTurns) !== JSON.stringify(snap.multiSpeechTurns) ||
      !partialSpeech(db, plan.projectId, plan.shotId, approval, snap.multiSpeechTurns.length))
    throw new Error("原逐句记录、付费身份或费用状态无法核实，已停止补发。");
  const reuse = rows.filter(completed);
  for (const row of reuse) {
    if (hashConfinedFile(dir, row.media_path) !== row.media_sha256)
      throw new Error("已完成的对白文件缺失或改变，请恢复素材，禁止重复生成。");
  }
  return { approval, reuse };
}

// Copy the receipt, never a charge. The original ledger row remains attached to its first approval.
export function carrySpeechReceipt(db: SqliteDriver, project: string, shot: string, approval: string,
  receipt: TurnReceipt, digest: string) {
  if (receipt.input_hash !== digest || !completed(receipt)) throw new Error("原对白输入已变更，未发送。");
  db.run(`INSERT INTO speech_turn_jobs
    (approval_id,turn_id,project_id,shot_id,input_hash,ledger_id,status,media_path,media_sha256)
    VALUES (?,?,?,?,?,?,'succeeded',?,?)`, approval, receipt.turn_id, project, shot, digest,
    receipt.ledger_id, receipt.media_path, receipt.media_sha256);
  return receipt;
}
