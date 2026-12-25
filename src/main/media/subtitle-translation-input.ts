import { createHash } from "node:crypto";
import type { ProjectWorkspace } from "../../shared/types/domain";
import type { FinalizedEpisodeTimelinePlan } from "./episode-timeline-plan";

export type SubtitleTranslationSource = {
  cueId: string;
  shotId: string;
  orderIndex: number;
  speaker: string;
  text: string;
  startSec: number | null;
  endSec: number | null;
};

export type SubtitleTranslationSnapshot = {
  timingSnapshotKey: string;
  lines: SubtitleTranslationSource[];
};

/**
 * Stable per-occurrence identity built from the finalized episode timeline plan.
 * Equal text occurring at different timeline positions receives distinct cueIds and is never deduplicated.
 */
export function buildSubtitleTranslationSnapshot(
  workspace: ProjectWorkspace,
  episodeId: string,
  plan: FinalizedEpisodeTimelinePlan,
  timingSnapshotKey: string,
): SubtitleTranslationSnapshot {
  const source = plan.cues.length
    ? plan.cues.map((cue) => ({
        shotId: cue.shotId,
        speaker: cue.speaker,
        text: cue.text,
        startSec: cue.start as number | null,
        endSec: cue.end as number | null,
      }))
    : workspace.shots
        .filter((shot) => shot.episodeId === episodeId && (shot.dialogue.trim() || shot.subtitle.trim()))
        .sort((a, b) => a.orderIndex - b.orderIndex)
        .map((shot) => ({
          shotId: shot.id,
          speaker: shot.speaker,
          text: (shot.dialogue || shot.subtitle).trim(),
          startSec: null,
          endSec: null,
        }));

  const lines: SubtitleTranslationSource[] = source.map((cue, orderIndex) => ({
    ...cue,
    orderIndex,
    cueId: `cue_${createHash("sha256")
      .update(
        JSON.stringify([
          episodeId,
          orderIndex,
          cue.shotId,
          cue.speaker,
          cue.text,
          cue.startSec,
          cue.endSec,
        ]),
      )
      .digest("hex")
      .slice(0, 24)}`,
  }));
  return { timingSnapshotKey, lines };
}

export function buildSubtitleTranslationInput(
  snapshot: SubtitleTranslationSnapshot,
  targetLang: string,
  glossary: Record<string, string> = {},
  shotIds?: string[],
  cueIds?: string[],
): { lines: SubtitleTranslationSource[]; prompt: string } {
  if (!targetLang.trim() || targetLang.length > 80) {
    throw new Error("请选择有效目标语言。");
  }
  if (shotIds && cueIds) {
    throw new Error("请按镜头或字幕条目选择补译，不能混用。");
  }
  if (
    shotIds &&
    (!shotIds.length ||
      new Set(shotIds).size !== shotIds.length ||
      shotIds.some((id) => !snapshot.lines.some((line) => line.shotId === id)))
  ) {
    throw new Error("补译镜头已变化，请重新选择。");
  }
  if (
    cueIds &&
    (!cueIds.length ||
      new Set(cueIds).size !== cueIds.length ||
      cueIds.some((id) => !snapshot.lines.some((line) => line.cueId === id)))
  ) {
    throw new Error("补译字幕已变化，请重新选择。");
  }
  const lines = snapshot.lines.filter(
    (line) =>
      (!shotIds || shotIds.includes(line.shotId)) && (!cueIds || cueIds.includes(line.cueId)),
  );
  if (!lines.length) {
    throw new Error("本集没有可翻译的台词或字幕");
  }
  const glossaryEntries = Object.entries(glossary)
    .map(([key, value]) => `${key} => ${value}`)
    .join("\n");
  const prompt = [
    `你是专业的短剧出海译制总监。请把以下台词自然地道地翻译为「${targetLang}」，适合口语配音与字幕时长匹配（保留句首方括号情绪标签如 [sighs]）。`,
    glossaryEntries ? `术语与专名锁定表（严禁改译）：\n${glossaryEntries}` : "",
    `逐条保留 cueId，重复原文也分别返回；仅返回严格 JSON 数组：[{"cueId":"...","translated":"..."}]`,
    JSON.stringify(lines),
  ]
    .filter(Boolean)
    .join("\n");
  return { lines, prompt };
}
