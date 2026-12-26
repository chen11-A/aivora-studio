import { audienceCues } from "../../shared/audience-cues";
import { performanceContractConflict } from "../../shared/performance-sheet-contract";
import type { Shot } from "../../shared/types/domain";
import type { LockedReferenceMediaItem } from "../../shared/types/jobs";

export function finalDirectorReview(shot: Shot, kind: string, prompt: string, refs: LockedReferenceMediaItem[],
  negative: string, editNotes: string[] = []) {
  const sheet = shot.performanceSheet;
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
  if (kind !== "video") return null;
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
