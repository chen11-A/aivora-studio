import type { Asset, DialogueTurn } from "../../shared/types/domain";
import type { DirectorProposal, DirectorProposedScene, DirectorProposedShot } from "../../shared/types/jobs";

export type ProposedShotWithTurns = DirectorProposedShot & {
  dialogueTurns?: DialogueTurn[];
  creativeRationale?: string;
};

export type ProposedSceneWithTurns = Omit<DirectorProposedScene, "shots"> & {
  shots: ProposedShotWithTurns[];
};

/** Optional structural sketch, never an inference about performance or unseen action. */
export function suggestCompactDialogueScenes(
  scenes: ProposedSceneWithTurns[],
  existingAssets: Asset[],
): ProposedSceneWithTurns[] {
  let ordinal = 0;
  return scenes.map((scene) => {
    const shots = [...scene.shots];
    const target = Math.max(4, Math.floor((shots.length * 2) / 3));
    while (shots.length > target) {
      const candidates = shots
        .slice(0, -1)
        .map((a, index) => {
          const b = shots[index + 1]!;
          const valid =
            a.speakerStatus === "confirmed" &&
            b.speakerStatus === "confirmed" &&
            a.speaker &&
            b.speaker &&
            a.dialogue.trim() &&
            b.dialogue.trim() &&
            !a.keyBeat &&
            !b.keyBeat &&
            !a.dialogueTurns?.length &&
            !b.dialogueTurns?.length &&
            [a, b].every(
              (s) =>
                existingAssets.filter(
                  (asset) => asset.kind === "character" && asset.name.trim() === s.speaker.trim(),
                ).length <= 1,
            ) &&
            a.sourceSpan &&
            b.sourceSpan &&
            a.sourceSpan.paragraphEnd + 1 === b.sourceSpan.paragraphStart &&
            a.dialogue.length + b.dialogue.length <= 24 &&
            a.durationSec + b.durationSec <= 30;
          return { index, score: valid ? a.dialogue.length + b.dialogue.length : Infinity };
        })
        .filter((entry) => Number.isFinite(entry.score))
        .sort((a, b) => a.score - b.score || a.index - b.index);
      if (!candidates.length) break;
      const index = candidates[0]!.index;
      const a = shots[index]!;
      const b = shots[index + 1]!;
      const merged: ProposedShotWithTurns = {
        ...a,
        scale: "中景",
        cameraMove: "固定",
        durationSec: a.durationSec + b.durationSec,
        visualPrompt: `同镜对白候选，人物位置与表演由作者确认：${a.visualPrompt}；${b.visualPrompt}`,
        dialogue: `${a.dialogue}\n${b.dialogue}`,
        subtitle: `${a.subtitle}\n${b.subtitle}`,
        dialogueTurns: [a, b].map((s, i) => ({
          id: `turn_${i + 1}`,
          speaker: s.speaker,
          speakerAssetId: s.speakerAssetId ?? null,
          text: s.dialogue,
        })),
        sourceSpan: {
          paragraphStart: a.sourceSpan!.paragraphStart,
          paragraphEnd: b.sourceSpan!.paragraphEnd,
        },
        sourceExcerpt: `${a.sourceExcerpt} / ${b.sourceExcerpt}`,
        characters: [...new Set([...a.characters, ...b.characters])],
        creativeRationale: `相邻两句、说话人已标注，合为一个固定中景候选（原文第 ${a.sourceSpan!.paragraphStart + 1}–${b.sourceSpan!.paragraphEnd + 1} 段）；是否合镜、站位和表演由作者决定。`,
      };
      shots.splice(index, 2, merged);
    }
    return {
      ...scene,
      shots: shots.map((shot) => ({
        ...shot,
        title: shot.title.replace(/^镜\s*\d+/, `镜 ${String(++ordinal).padStart(2, "0")}`),
      })),
    };
  });
}

export function addOfflineShotOptionWarnings(
  proposal: DirectorProposal,
  option?: "conservative" | "compact",
): void {
  if (!proposal.grounding) return;
  if (option === "compact") {
    proposal.grounding.warnings.push(
      "合镜仅依据相邻短句和明确说话人提出，不推断人物动作或审美效果；作者可保留逐句版本或自行调整。若说话人或出处不明确，保持分镜并待确认。",
    );
  }
  if (
    proposal.scenes.some((scene) =>
      scene.shots.some(
        (shot, index) =>
          index >= 2 &&
          scene.shots[index - 1]?.scale === shot.scale &&
          scene.shots[index - 2]?.scale === shot.scale,
      ),
    )
  ) {
    proposal.grounding.warnings.push(
      "存在至少三镜连续相同景别；可检查节奏和切镜动机，也可保留有意重复。此提醒不判定作品质量。",
    );
  }
}
