import type { StoryFactEvent } from "./types/story-facts";

export interface StoryFactPromptRecord {
  order: number;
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
  return match ? match.name : trimmed;
}

export function storyFactPromptRecord(
  record: StoryFactEvent,
  assets: ReadonlyArray<{ id: string; name: string }>,
): StoryFactPromptRecord {
  const label = (value: string) => resolveStoryEntityLabel(value, assets);
  return {
    order: record.storyOrder,
    branch: record.branch,
    kind: record.event.kind,
    subject: record.event.subject,
    object: label(record.event.object),
    holder: label(record.event.holder),
    fromHolder: label(record.event.fromHolder),
    knowers: record.event.knowers.map(label),
    hand: record.event.hand,
    sourceEpisodeId: record.event.sourceEpisodeId,
    sourceSceneId: record.event.sourceSceneId,
    sourceShotId: record.event.sourceShotId,
    evidence: record.event.evidence,
  };
}
