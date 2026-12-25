import type { StoryFactEvent, StoryFactProjection } from "../../shared/types/story-facts";

/** Projects only the author's explicit events, in story order and within one branch. */
export function projectStoryFacts(events: StoryFactEvent[]): StoryFactProjection {
  const props = new Map<string, StoryFactProjection["props"][number]>();
  const beliefs = new Map<string, StoryFactProjection["beliefs"][number]>();
  const warnings: string[] = [];
  for (const event of events) {
    if (event.kind === "world_fact" || event.kind === "character_belief") {
      const subject = event.kind === "world_fact" ? null : event.subjectCharacterId;
      beliefs.set(`${subject ?? "world"}\0${event.factKey}`, { subjectCharacterId: subject, factKey: event.factKey, value: event.stale ? "unknown" : event.factValue!, sourceId: event.id });
      if (event.stale) warnings.push(`事件 ${event.id} 的来源已变化，事实待重新确认。`);
      continue;
    }
    const id = event.propId!;
    const before = props.get(id);
    if (event.stale || event.kind === "unknown_prop") {
      props.set(id, { propId: id, holderId: null, hand: "unknown", sourceId: event.id, status: "unknown" });
      if (event.stale) warnings.push(`事件 ${event.id} 的来源已变化，道具状态待重新确认。`);
      continue;
    }
    if (event.kind === "transfer_prop" && (!before || before.status !== "known" || before.holderId !== event.fromCharacterId || before.hand !== event.fromHand)) {
      props.set(id, { propId: id, holderId: null, hand: "unknown", sourceId: event.id, status: "conflict" });
      warnings.push(`事件 ${event.id} 的交出人或手别与上一条已确认记录不符或未知。`);
      continue;
    }
    if (event.kind === "observe_prop" && before?.status === "known" && (before.holderId !== event.toCharacterId || before.hand !== event.toHand)) {
      props.set(id, { propId: id, holderId: null, hand: "unknown", sourceId: event.id, status: "conflict" });
      warnings.push(`事件 ${event.id} 的持有人或手别变化缺少交接事件。`);
      continue;
    }
    const isUnknown = !event.toCharacterId || !event.toHand || event.toHand === "unknown";
    props.set(id, { propId: id, holderId: isUnknown ? null : event.toCharacterId, hand: isUnknown ? "unknown" : event.toHand!, sourceId: event.id, status: isUnknown ? "unknown" : "known" });
  }
  return { events, history: [], props: [...props.values()], beliefs: [...beliefs.values()], warnings };
}
