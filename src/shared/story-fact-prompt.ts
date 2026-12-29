import type { StoryFactEvent } from "./types/story-facts";

export interface StoryFactPromptRecord {
  from?: string; to?: string; fact?: string; stateLabel?: string;
  order: number;
  basis?: StoryFactEvent["event"]["basis"];
  listeners?: string[];
  narrativeOrder?: number;
  recollection?: { scope: string; holder: string; fromHolder: string; knowers: string[]; hand: string };
  branch: string;
  kind: StoryFactEvent["event"]["kind"];
  subject: string;
  object: string;
  holder: string;
  fromHolder: string;
  knowers: string[];
  hand: StoryFactEvent["event"]["hand"];
  sourceEpisodeId: string;
  sourceSceneId: string | null;
  sourceShotId: string | null;
  evidence: string;
}

export function resolveStoryEntityLabel(
  raw: string,
  assets: ReadonlyArray<{ id: string; name: string }>,
): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const match = assets.find((asset) => asset.id === trimmed);
  const name = match?.name ?? trimmed;
  if (assets.filter(a => a.name === name).length > 1) {
    return match ? `${name}（${match.id}）` : `${name}（同名，待指定角色）`;
  }
  return match ? match.name : trimmed;
}

export function storyFactPromptRecord(
  record: StoryFactEvent,
  assets: ReadonlyArray<{ id: string; name: string }>,
): StoryFactPromptRecord {
  const label = (value: string) => resolveStoryEntityLabel(value, assets);
  const memory = record.event.kind === "flashback";
  return {
    order: record.storyOrder,
    ...(record.event.basis ? { basis: record.event.basis } : {}),
    ...(record.event.narrativeOrder !== undefined ? { narrativeOrder: record.event.narrativeOrder } : {}),
    branch: record.branch,
    kind: record.event.kind,
    subject: record.event.subject,
    ...(record.event.kind === "character_emotion" || record.event.kind === "character_relation"
      ? { from: label(record.event.fromHolder), to: label(record.event.holder), fact: record.event.subject,
          stateLabel: record.stale ? "待复核" : record.event.object, object: record.stale ? "待复核" : record.event.object }
      : { object: label(record.event.object) }),
    ...(memory ? { recollection: {
      scope: "仅为回忆内容，不改变当前持有人，也不证明角色现在知情。",
      holder: label(record.event.holder), fromHolder: label(record.event.fromHolder),
      knowers: record.event.knowers.map(label), hand: record.event.hand,
    } } : {}),
    holder: memory ? "" : label(record.event.holder),
    fromHolder: memory ? "" : label(record.event.fromHolder),
    knowers: record.event.kind === "knowledge" ? record.event.knowers.map(label) : [],
    ...(record.event.kind === "lie" ? { listeners: record.event.knowers.map(label) } : {}),
    hand: memory ? "unknown" : record.event.hand,
    sourceEpisodeId: record.event.sourceEpisodeId,
    sourceSceneId: record.event.sourceSceneId,
    sourceShotId: record.event.sourceShotId,
    evidence: record.event.evidence,
  };
}
