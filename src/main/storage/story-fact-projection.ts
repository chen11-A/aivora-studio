import type { StoryFactEvent, StoryFactProjection } from "../../shared/types/story-facts";

/** Projects only the author's explicit events, in story order and within one branch. */
export function projectStoryFacts(events: StoryFactEvent[]): StoryFactProjection {
  const props = new Map<string, StoryFactProjection["props"][number]>();
  const beliefs = new Map<string, StoryFactProjection["beliefs"][number]>();
  const emotions = new Map<string, NonNullable<StoryFactProjection["emotions"]>[number]>();
  const relations = new Map<string, NonNullable<StoryFactProjection["relations"]>[number]>();
  const warnings: string[] = [];
  for (const event of events) {
    if (event.kind === "character_emotion") {
      const subject = event.subjectCharacterId!;
      const emotionKey = event.factKey.trim() || "当前情绪";
      emotions.set(`${subject}\0${emotionKey}`, {
        subjectCharacterId: subject,
        emotionKey,
        stateLabel: event.stale ? "待复核" : (event.stateLabel?.trim() || emotionKey),
        sourceId: event.id,
        stale: event.stale,
      });
      if (event.stale) warnings.push(`事件 ${event.id} 的来源已变化，角色情绪待重新确认。`);
      continue;
    }
    if (event.kind === "character_relation") {
      const from = event.fromCharacterId!;
      const to = event.toCharacterId!;
      const relationKey = event.factKey.trim() || "关系";
      relations.set(`${from}\0${to}\0${relationKey}`, {
        fromCharacterId: from,
        toCharacterId: to,
        relationKey,
        stateLabel: event.stale ? "待复核" : (event.stateLabel?.trim() || relationKey),
        sourceId: event.id,
        stale: event.stale,
      });
      if (event.stale) warnings.push(`事件 ${event.id} 的来源已变化，人物关系待重新确认。`);
      continue;
    }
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
  return {
    events,
    history: [],
    props: [...props.values()],
    beliefs: [...beliefs.values()],
    emotions: [...emotions.values()],
    relations: [...relations.values()],
    warnings,
  };
}
