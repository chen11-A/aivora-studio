import type { Episode, Shot } from "./types/domain";
import { stripStoryBeatMarker } from "./story-obligations";
import { isScreenplayTargetHeader } from "./screenplay-writing";

export type FirstFrameCriticalKind = "door_closed" | "hand_contact" | "bell_attachment";
export const FIRST_FRAME_CRITICAL_LABELS: Record<FirstFrameCriticalKind, string> = {
  door_closed: "门的开合状态与剧本一致",
  hand_contact: "手掌与门或把手的接触关系正确",
  bell_attachment: "铃铛确实固定在门扇或指定位置",
};

/** Only explicit text creates required checks; absence of a match is not a visual pass. */
export function detectFirstFrameCriticalChecks(shot: Pick<Shot, "visualPrompt" | "sourceSpan">, episode: Pick<Episode, "scriptText"> | undefined): FirstFrameCriticalKind[] {
  const paragraphs = (episode?.scriptText.split(/\r?\n+/) ?? []).map((line) => line.trim())
    .filter((line) => Boolean(stripStoryBeatMarker(line)) && !isScreenplayTargetHeader(line)).map(stripStoryBeatMarker);
  const span = shot.sourceSpan;
  const source = span ? paragraphs.slice(span.paragraphStart, span.paragraphEnd + 1).join(" ") : "";
  const text = `${shot.visualPrompt} ${source}`;
  const hasDoor = /门|门扇|门把/.test(text);
  const result: FirstFrameCriticalKind[] = [];
  if (hasDoor && /(关闭|关上|关紧|合上|闭合|关门|门关|门闭)/.test(text)) result.push("door_closed");
  if (hasDoor && /(手|手掌|手指)/.test(text) && /(接触|握|触|推|拉|按|抓|扶)/.test(text)) result.push("hand_contact");
  if (hasDoor && /(铃|铃铛|铜铃)/.test(text)) result.push("bell_attachment");
  return result;
}
