import type { StoryFactEvent } from "./types/story-facts";

export function storyFactPromptRecord(event: StoryFactEvent, assets: ReadonlyArray<{ id: string; name: string }>) {
  const name = (id: string | null) => id ? assets.find((asset) => asset.id === id)?.name ?? "未知" : "未知";
  return { order: event.storyOrder, kind: event.kind, prop: name(event.propId), from: name(event.fromCharacterId), fromHand: event.fromHand,
    to: name(event.toCharacterId), toHand: event.toHand, subject: name(event.subjectCharacterId), fact: event.factKey, value: event.factValue,
    ...(event.stateLabel ? { stateLabel: event.stateLabel } : {}), evidence: event.evidence };
}
