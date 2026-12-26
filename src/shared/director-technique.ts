import { isEpisodeFrozen } from "./rework-impact";
import { evaluatePerformanceSheetState, performanceContractConflict } from "./performance-sheet";
import { checks, techniqueIssue, techniqueLine } from "./technique-line";
import { mismatch, repeatsEvidence, sourceIssue, type FitSource } from "./technique-fit";
import type { ProjectWorkspace, Shot } from "./types/domain";
import { ShotPerformanceSheetSchema, type ShotPerformanceSheet } from "./types/performance-sheet";

type Card = FitSource & {
  id: string; purpose: keyof typeof checks; role: string; enabled: boolean;
  retiredAt?: string; candidate?: { failed: boolean };
  source?: string; evidence?: string; observation?: string; counterexample?: string;
};

/** Pure preview. The caller confirms the source again and saves the reviewed sheet via editShot. */
export function applyTechnique(ws: ProjectWorkspace, shot: Shot, card: Card, adjust: string, eventId?: string): ShotPerformanceSheet {
  if (ws.readOnlyReason || ws.archiveRescue || shot.locked || isEpisodeFrozen(ws, shot.episodeId) ||
      !ws.shots.some(s => s.id === shot.id && s.episodeId === shot.episodeId))
    throw new Error("请回到可编辑的当前镜头。");
  if (!card.enabled || card.retiredAt || card.role !== "正例" || card.candidate?.failed)
    throw new Error("只可应用已启用且仍有效的正例。");
  const instruction = adjust.trim();
  if (!instruction || instruction.length > 360) throw new Error("请写 1 至 360 字的本镜原创指令。");
  const conflictReason = sourceIssue(card, shot) ?? mismatch(card, shot) ?? mismatch(card, shot, instruction);
  if (conflictReason) throw new Error(conflictReason);
  if (repeatsEvidence(card, instruction)) throw new Error("指令与参考笔记重复，请只写本镜原创动作。");
  const t = { cardId: card.id, purpose: card.purpose, instruction, spatialCheck: checks[card.purpose],
    shotId: shot.id, projectId: ws.project.id, ...(eventId ? {eventId} : {}) };
  const issue = techniqueIssue(t, ws.project.id, shot.id);
  if (issue) throw new Error(issue);
  const state = evaluatePerformanceSheetState(ws, shot);
  if (state.status === "needs_review") throw new Error("表演单已过期，请先复核原单。");
  const old = shot.performanceSheet;
  if (instruction.includes("本镜技法：") || /\[单镜表演单|\[场记与连戏约束\]/.test(instruction) ||
      [shot.visualPrompt, old?.intent, ...old?.beats.map(b => b.action) ?? [], ...old?.keepConstraints ?? []]
        .some(text => text?.trim() === instruction))
    throw new Error("已有同一指令或含完整表演单包装，请只写本镜新增动作。");
  if (old?.technique?.instruction === instruction && old.technique.cardId === card.id)
    throw new Error("本镜已应用该技法和指令。");
  const soleBeat = old?.beats.length === 1 ? old.beats[0] : undefined;
  const replaceOwnBeat = soleBeat && old?.sourceMode === "offline_draft" &&
    old.providerSummary === "本机原创技法" && old.technique &&
    soleBeat.action.trim() === old.technique.instruction.trim();
  if (!replaceOwnBeat && old?.technique && old.beats.some(b => b.action.trim() === old.technique!.instruction.trim()))
    throw new Error("旧技法已写进手动节拍，请先在表演单调整对应节拍，避免新旧动作同时发出。");
  const draft = ShotPerformanceSheetSchema.parse({
    ...old,
    ...(replaceOwnBeat ? { beats: [{ ...soleBeat, action: instruction }] } : {}),
    ...(state.status === "none" ? {
      sourceMode: "offline_draft", providerSummary: "本机原创技法",
      beats: [{ order: 1, timeRange: "0-" + shot.durationSec, action: instruction }],
    } : {}),
    technique: t, dependencyDigest: state.currentDigest, updatedAt: new Date().toISOString(),
  });
  const conflict = performanceContractConflict(shot.visualPrompt, draft, shot.negativePrompt, "[单镜表演单]\n" + techniqueLine(t));
  if (conflict) throw new Error(conflict);
  return draft;
}
