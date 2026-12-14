import { collectStoryObligations, normalizeStoryEvidence } from "../../shared/story-obligations";
import type { DirectorProposal } from "../../shared/types/jobs";
import type { ScriptReviewIssue } from "../../shared/types/story-pipeline";

export function reviewStoryObligations(
  proposal: DirectorProposal,
  markedParagraphs: readonly string[],
): Array<Omit<ScriptReviewIssue, "id">> {
  const issues: Array<Omit<ScriptReviewIssue, "id">> = [];
  const beats = collectStoryObligations(markedParagraphs);
  let lastScene = -1;
  let lastShot = -1;
  let lastChar = 0;
  for (const { paragraphIndex, text } of beats) {
    const clauses = text.split(/[。！？；，、]/).map(normalizeStoryEvidence).filter(Boolean);
    let candidateScene: number | null = null;
    const covered = proposal.scenes.some((scene, sceneIndex) => {
      if (scene.paragraphStart !== undefined && scene.paragraphEnd !== undefined &&
          (paragraphIndex < scene.paragraphStart || paragraphIndex > scene.paragraphEnd)) return false;
      let shotIndex = sceneIndex === lastScene ? lastShot : 0;
      if (sceneIndex < lastScene || !clauses.length) return false;
      let char = sceneIndex === lastScene ? lastChar : 0;
      for (const clause of clauses) {
        let found = false;
        for (; shotIndex < scene.shots.length; shotIndex++, char = 0) {
          const shot = scene.shots[shotIndex]!;
          if (!shot.sourceSpan || shot.sourceSpan.paragraphStart > paragraphIndex ||
              shot.sourceSpan.paragraphEnd < paragraphIndex) continue;
          candidateScene ??= sceneIndex;
          const evidence = [shot.visualPrompt, shot.dialogue ? `${shot.speaker}：${shot.dialogue}` : ""]
            .map(normalizeStoryEvidence).join("\n");
          const start = evidence.indexOf(clause, char);
          if (start < 0) continue;
          char = start + clause.length;
          found = true;
          break;
        }
        if (!found) return false;
      }
      lastScene = sceneIndex;
      lastShot = shotIndex;
      lastChar = char;
      return true;
    });
    if (!covered) issues.push({
      severity: "warn", category: "missing_required_story_beat",
      sceneIndex: candidateScene, shotIndex: null, shotId: null, paragraphIndex,
      locationLabel: `原文第 ${paragraphIndex + 1} 段`,
      message: `未按原文顺序在对应镜头的画面或对白中核对到必拍事件：${text.slice(0, 100)}`,
      suggestion: "请补足事件的原因和结果。如用等义画面表达，请先看预演确认，不要只看原文段号或镜头标题。",
    });
  }
  return issues;
}
