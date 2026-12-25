import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolveConfinedMediaPath } from "../media/media-protocol";
import { runProviderSpeech } from "../providers/speech-provider";
import type { ProjectStore } from "../storage/project-store";
import { authorizeAndReserveBudget, markBudgetEntryDispatched, quotePaidAction, settleBudgetEntry } from "./budget-ledger";
import { trackPaidGeneration } from "./in-flight-generation";
import type { LockedSpeechTurn } from "./speech-turn-plan";

type TurnRow = { turn_id: string; input_hash: string; ledger_id: string; status: string; media_path: string | null; media_sha256: string | null };
export type SpeechTurnResult = { turn: LockedSpeechTurn; mediaPath: string; mediaSha256: string };

/** Durable, sequential paid calls. Existing unknown results never generate a second POST. */
export async function executeSpeechTurns(input: {
  projects: ProjectStore; projectId: string; shotId: string; approvalId: string;
  turns: LockedSpeechTurn[]; protocol: "openai-tts" | "gemini-official" | "fish-tts" | "elevenlabs-tts"; baseUrl: string;
  apiKey: string; modelId: string; providerLabel: string; fetcher: typeof fetch;
  assertCurrent: () => void;
  recoverOnly?: boolean;
  onDispatch?: () => void;
}): Promise<SpeechTurnResult[]> {
  const { projects, projectId, shotId, approvalId, turns } = input;
  if (!turns.length || new Set(turns.map((turn) => turn.id)).size !== turns.length) throw new Error("逐句任务为空或包含重复 ID");
  const dir = projects.resolveProjectDir(projectId);
  if (!dir) throw new Error("找不到作品目录");
  const hash = (turn: LockedSpeechTurn) => createHash("sha256").update(JSON.stringify({ turn, turns, projectId, shotId, protocol: input.protocol, baseUrl: input.baseUrl, modelId: input.modelId })).digest("hex");
  const rows = projects.withProjectDb(projectId, (db) => db.transaction(() => turns.map((turn) => {
    const old = db.get<TurnRow>("SELECT * FROM speech_turn_jobs WHERE approval_id = ? AND turn_id = ?", approvalId, turn.id);
    const inputHash = hash(turn);
    if (old) {
      if (old.input_hash !== inputHash) throw new Error("逐句输入已变化，请重新确认");
      return old;
    }
    if (input.recoverOnly) throw new Error("逐句任务尚未预留，请重新确认后执行");
    const entry = authorizeAndReserveBudget(db, { projectId, shotId, kind: "speech", quotedCents: quotePaidAction({ kind: "speech", modelId: input.modelId }).quotedCents,
      approvalId, dispatchId: `turn_${randomUUID()}`, inputSha256: inputHash, providerLabel: input.providerLabel, modelId: input.modelId, note: `逐句配音 ${turn.id}` });
    db.run("INSERT INTO speech_turn_jobs (approval_id, turn_id, project_id, shot_id, input_hash, ledger_id, status) VALUES (?, ?, ?, ?, ?, ?, 'reserved')", approvalId, turn.id, projectId, shotId, inputHash, entry.id);
    return { turn_id: turn.id, input_hash: inputHash, ledger_id: entry.id, status: "reserved", media_path: null, media_sha256: null };
  })));
  const results: SpeechTurnResult[] = [];
  for (const [index, turn] of turns.entries()) {
    const row = rows[index]!;
    if (row.status === "succeeded" && row.media_path && row.media_sha256) {
      const absolute = resolveConfinedMediaPath(dir, row.media_path);
      if (!absolute || !existsSync(absolute) || createHash("sha256").update(readFileSync(absolute)).digest("hex") !== row.media_sha256) {
        throw new Error(`对白「${turn.id}」的已生成音频丢失或损坏，请恢复素材，禁止重新付费提交`);
      }
      results.push({ turn, mediaPath: row.media_path, mediaSha256: row.media_sha256 });
      continue;
    }
    if (row.status !== "reserved") throw new Error(`对白「${turn.id}」的远端结果未确认，请查账或找回，禁止重发`);
    if (input.recoverOnly) throw new Error(`对白「${turn.id}」尚未发送，找回操作不会发起新的付费请求`);
    input.assertCurrent();
    projects.withProjectDb(projectId, (db) => db.transaction(() => {
      const current = db.get<TurnRow>("SELECT * FROM speech_turn_jobs WHERE approval_id = ? AND turn_id = ?", approvalId, turn.id);
      if (!current || current.status !== "reserved") throw new Error("逐句任务状态已变化");
      markBudgetEntryDispatched(db, row.ledger_id);
      db.run("UPDATE speech_turn_jobs SET status = 'dispatched' WHERE approval_id = ? AND turn_id = ?", approvalId, turn.id);
    }));
    input.onDispatch?.();
    const finish = trackPaidGeneration(projectId, row.ledger_id);
    try {
      const common = { baseUrl: input.baseUrl, apiKey: input.apiKey, modelId: input.modelId, text: turn.text, voice: turn.voiceId, projectDir: dir };
      const media = await runProviderSpeech({ ...common, protocol: input.protocol, speechStyle: turn.emotionTag }, input.fetcher);
      projects.withProjectDb(projectId, (db) => db.transaction(() => {
        db.run("UPDATE speech_turn_jobs SET status = 'succeeded', media_path = ?, media_sha256 = ? WHERE approval_id = ? AND turn_id = ?", media.mediaPath, media.mediaSha256, approvalId, turn.id);
        settleBudgetEntry(db, row.ledger_id, "succeeded");
      }));
      results.push({ turn, ...media });
    } catch (error) {
      projects.withProjectDb(projectId, (db) => db.transaction(() => {
        db.run("UPDATE speech_turn_jobs SET status = 'unknown' WHERE approval_id = ? AND turn_id = ?", approvalId, turn.id);
        settleBudgetEntry(db, row.ledger_id, "unknown", { note: "逐句配音已发送，结果待核实" });
      }));
      throw error;
    } finally { finish(); }
  }
  return results;
}
