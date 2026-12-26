import { episodeDisclosureProblem } from "./director-subtitle-window";
import { hasTechniqueEvidence, techniqueIssue } from "../../shared/technique-line";
import { audienceCues } from "../../shared/audience-cues";
import { performanceContractConflict } from "../../shared/performance-sheet-contract";
import type { ProjectWorkspace, Shot } from "../../shared/types/domain";
import type { LockedReferenceMediaItem } from "../../shared/types/jobs";

export function directorDisclosureProblem(shot: Shot, kind: string, ws?: ProjectWorkspace) {
  const cues = audienceCues(shot);
  const prohibited = cues.filter(line => line.startsWith("禁止提前："));
  const spoken = [shot.subtitle, shot.dialogue, ...shot.dialogueTurns?.map(t => t.text) ?? []];
  const forbidden = prohibited.flatMap(line =>
    Array.from(line.matchAll(/「([^」]+)」/gu), m => m[1]!.trim()).filter(Boolean));
  for (const word of forbidden) {
    if (spoken.some(line => line?.includes(word))) return "禁止提前披露的「" + word + "」出现在字幕或对白中，请先复核。";
    if (kind !== "speech" && [shot.visibleTextConstraint, ...cues.filter(line => line.startsWith("本镜必须交代："))]
      .some(line => line?.includes(word))) return "禁止提前披露的「" + word + "」同时出现在文字或必交代项中，请先复核。";
  }
  return ws ? episodeDisclosureProblem(ws, shot, forbidden) : null;
}

export function finalDirectorReview(shot: Shot, kind: string, prompt: string, refs: LockedReferenceMediaItem[],
  negative: string, editNotes: string[] = [], ws?: ProjectWorkspace) {
  const disclosure = directorDisclosureProblem(shot, kind, ws);
  if (disclosure) return disclosure;
  if (kind !== "video") return null;
  const sheet = shot.performanceSheet;
  if (sheet?.technique) {
    if (!ws) return "缺少本镜技法所属作品，请重新准备。";
    const issue = techniqueIssue(sheet.technique, ws.project.id, shot.id);
    if (issue) return issue;
    if (!hasTechniqueEvidence(prompt, sheet)) return "实际视频指令未包含已应用的本镜技法，请核对。";
  }
  const missing = (shot.requiredRefAssetIds ?? []).filter(id => !refs.some(item => item.assetId === id && item.mediaSha256));
  if (missing.length) return "最终视频输入缺少指定必传参考，请核对实际槽位。";
  if (!sheet) return null;
  const conflict = performanceContractConflict(shot.visualPrompt, sheet, negative, prompt);
  if (conflict) return conflict;
  for (const raw of sheet.keepConstraints) {
    const line = raw.trim();
    if (!line || editNotes.includes(line)) continue;
    if (!prompt.includes(line)) return "视频指令缺少已采用的守恒约束「" + line + "」，请核对表演单。";
  }
  return null;
}
