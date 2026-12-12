import { collectStoryObligations, normalizeStoryEvidence } from "../../shared/story-obligations";
import type { DirectorProposal } from "../../shared/types/jobs";
import type { ScriptReviewIssue } from "../../shared/types/story-pipeline";

export function reviewStoryObligations(
  proposal: DirectorProposal,
  markedParagraphs: readonly string[],
): Array<Omit<ScriptReviewIssue, "id">> {
  const issues: Array<Omit<ScriptReviewIssue, "id">> = [];
  const beats = collectStoryObligations(markedParagraphs);
  for (const { paragraphIndex, text } of beats) {
    const clauses = text.split(/[。！？；，、]/).map(normalizeStoryEvidence).filter(Boolean);
    let candidateScene: number | null = null;
    const covered = proposal.scenes.some((scene, sceneIndex) => {
      if (scene.paragraphStart !== undefined && scene.paragraphEnd !== undefined &&
          (paragraphIndex < scene.paragraphStart || paragraphIndex > scene.paragraphEnd)) return false;
      const shots = scene.shots.filter((shot) => shot.sourceSpan &&
        shot.sourceSpan.paragraphStart <= paragraphIndex && shot.sourceSpan.paragraphEnd >= paragraphIndex);
      if (!shots.length) return false;
      candidateScene ??= sceneIndex;
      const evidence = shots.flatMap((shot) => [shot.visualPrompt, shot.dialogue, ...(shot.dialogue ? [`${shot.speaker}：${shot.dialogue}`] : [])]).map(normalizeStoryEvidence);
      return clauses.length > 0 && clauses.every((clause) => evidence.some((item) => item.includes(clause)));
    });
    if (!covered) issues.push({
      severity: "warn", category: "missing_required_story_beat",
      sceneIndex: candidateScene, shotIndex: null, shotId: null, paragraphIndex,
      locationLabel: `原文第 ${paragraphIndex + 1} 段`,
      message: `未在对应镜头的画面或对白中核对到必拍事件：${text.slice(0, 100)}`,
      suggestion: "请补足事件的原因和结果。如用等义画面表达，请先看预演确认，不要只看原文段号或镜头标题。",
    });
  }
  return issues;
}
