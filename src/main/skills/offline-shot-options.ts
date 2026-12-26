import { isSpeakerOffscreen } from "./onscreen-characters";
import type { Asset, DialogueTurn } from "../../shared/types/domain";
import type { DirectorProposal, DirectorProposedScene, DirectorProposedShot } from "../../shared/types/jobs";

export type ProposedShotWithTurns = DirectorProposedShot & {
  dialogueTurns?: DialogueTurn[];
  creativeRationale?: string;
};

export type ProposedSceneWithTurns = Omit<DirectorProposedScene, "shots"> & {
  shots: ProposedShotWithTurns[];
};

function eligible(shot: ProposedShotWithTurns, assets: Asset[]) {
  return shot.speakerStatus === "confirmed" && Boolean(shot.speaker.trim()) && shot.speaker !== "旁白" &&
    Boolean(shot.dialogue.trim()) && !shot.keyBeat && !shot.dialogueTurns?.length &&
    !shot.continuityIn && !shot.continuityOut && !shot.allowedChanges?.length &&
    Boolean(shot.sourceSpan && shot.sourceSpan.paragraphStart === shot.sourceSpan.paragraphEnd) &&
    !isSpeakerOffscreen(shot.visualPrompt, shot.speaker) &&
    !/(?:【(?:闪回|回忆|切至|转场|回到现实)】|画外音|切入|切出|转场|与此同时)/.test(shot.visualPrompt) &&
    assets.filter((asset) => asset.kind === "character" && asset.name.trim() === shot.speaker.trim()).length <= 1;
}

function score(a: ProposedShotWithTurns, b: ProposedShotWithTurns) {
  if (a.sourceSpan!.paragraphEnd + 1 !== b.sourceSpan!.paragraphStart ||
      a.dialogue.length + b.dialogue.length > 24 || a.durationSec + b.durationSec > 30) return Infinity;
  const response = /[?？][”」』"']?$/.test(a.dialogue.trim()) && a.speaker !== b.speaker;
  // Prefer grouping a question with its answer, avoiding a cut between them.
  return a.dialogue.length + b.dialogue.length - (response ? 24 : 0) + (a.speaker === b.speaker ? 4 : 0);
}

/** Select disjoint pairs. A locally shortest middle pair must not rule out both neighbours. */
function compactPairs(shots: ProposedShotWithTurns[], assets: Asset[]) {
  const wanted = shots.length - Math.max(4, Math.floor(shots.length * 2 / 3));
  if (wanted <= 0) return new Set<number>();
  const usable = shots.map((shot) => eligible(shot, assets));
  const costs = shots.map((a, i) => usable[i] && usable[i + 1] ? score(a, shots[i + 1]!) : Infinity);
  // Long scenes are bounded by the number of source lines, without quadratic allocation.
  const available: number[] = Array(shots.length + 2).fill(0);
  for (let i = shots.length - 1; i >= 0; i--) {
    available[i] = Number.isFinite(costs[i]) ? 1 + available[i + 2]! : available[i + 1]!;
  }
  let remaining = Math.min(wanted, available[0]!);
  const selected = new Set<number>();
  for (let i = 0; i < shots.length && remaining > 0; i++) {
    if (!Number.isFinite(costs[i])) continue;
    if (available[i + 1]! >= remaining && costs[i]! > Math.min(costs[i + 1] ?? Infinity, costs[i + 2] ?? Infinity)) continue;
    selected.add(i);
    remaining--;
    i++;
  }
  return selected;
}

export function suggestCompactDialogueScenes(
  scenes: ProposedSceneWithTurns[],
  existingAssets: Asset[],
): ProposedSceneWithTurns[] {
  let ordinal = 0;
  return scenes.map((scene) => {
    const pairs = compactPairs(scene.shots, existingAssets);
    const shots: ProposedShotWithTurns[] = [];
    for (let index = 0; index < scene.shots.length; index++) {
      const a = scene.shots[index]!;
      if (!pairs.has(index)) {
        shots.push(a);
        continue;
      }
      const b = scene.shots[++index]!;
      const scale = a.speaker === b.speaker ? "近景" : "中景";
      const reason = a.speaker === b.speaker ? "同一人接续说话" :
        /[?？][”」』"']?$/.test(a.dialogue.trim()) ? "一问一答，保留反应时间" : "两句相邻的短对白";
      const start = a.sourceSpan!.paragraphStart;
      const end = b.sourceSpan!.paragraphEnd;
      shots.push({
        ...a, scale,
        durationSec: a.durationSec + b.durationSec,
        visualPrompt: a.visualPrompt + "\n" + b.visualPrompt,
        dialogue: a.dialogue + "\n" + b.dialogue,
        subtitle: a.subtitle + "\n" + b.subtitle,
        dialogueTurns: [a, b].map((s, i) => ({
          id: "turn_" + (i + 1),
          speaker: s.speaker,
          speakerAssetId: s.speakerAssetId ?? null,
          text: s.dialogue,
        })),
        sourceSpan: { paragraphStart: start, paragraphEnd: end },
        sourceExcerpt: a.sourceExcerpt + " / " + b.sourceExcerpt,
        characters: [...new Set([...a.characters, ...b.characters])],
        creativeRationale: reason + "。沿用前镜" + a.cameraMove + "，建议" + scale +
          "。原文第 " + (start + 1) + "、" + (end + 1) + " 段分别保留 " + a.durationSec + " 和 " + b.durationSec + " 秒。",
      });
    }
    return {
      ...scene,
      shots: shots.map((shot) => ({
        ...shot,
        title: shot.title.replace(/^镜\s*\d+/, "镜 " + String(++ordinal).padStart(2, "0")),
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
      "合镜只处理相邻短句，原有说话人和顺序保留。关键动作、画外音和说话人待定的句子分开。",
    );
  }
  const flat = proposal.scenes.flatMap((scene) => scene.shots);
  const pairs = flat.filter((s) => s.creativeRationale);
  if (option === "compact") {
    const totalSec = flat.reduce((sum, shot) => sum + shot.durationSec, 0);
    proposal.grounding.warnings.push("合镜前 " + (flat.length + pairs.length) + " 镜，候选 " + flat.length + " 镜，共 " + totalSec + " 秒。");
  }
  const flatRhythm = proposal.scenes.some((scene) => scene.shots.some((shot, index, shots) => {
    const group = shots.slice(index, index + 3);
    return group.length === 3 && group.every((item) => item.cameraMove === shot.cameraMove && item.durationSec === shot.durationSec);
  }));
  if (flatRhythm || flat.some((shot) => shot.speakerStatus === "unconfirmed")) {
    proposal.grounding.warnings.push("建议导演复核" + (flatRhythm ? "连续同运镜、同时长的三镜，检查问答停顿" : "待确认的说话人") + "。未自动调用在线服务。");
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
