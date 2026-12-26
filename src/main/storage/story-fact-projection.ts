import type {
  ProjectedFlashbackEntry,
  ProjectedKnowledgeState,
  ProjectedPropState,
  StoryFactEvent,
  StoryFactProjection,
  StoryFactProvenance,
} from "../../shared/types/story-facts";

function toProvenance(event: StoryFactEvent): StoryFactProvenance {
  return {
    eventId: event.id,
    branch: event.branch,
    storyOrder: event.storyOrder,
    kind: event.event.kind,
    sourceEpisodeId: event.event.sourceEpisodeId,
    sourceSceneId: event.event.sourceSceneId,
    sourceShotId: event.event.sourceShotId,
    evidence: event.event.evidence,
    stale: event.stale,
  };
}

/**
 * Deterministic cross-episode projection for a single branch up to an optional `beforeOrder`.
 * Invariants:
 * - `lie` NEVER promotes `knowsTruth` to `true` (creates/updates `deceived` state unless already truthfully known).
 * - `flashback` NEVER mutates current prop possession or present-day knowledge.
 * - Every prop holder and character knowledge conclusion carries full event & episode/scene/shot provenance.
 */
export function projectStoryFacts(params: {
  projectId: string;
  branch: string;
  allActiveEvents: StoryFactEvent[];
  history?: StoryFactEvent[];
  beforeOrder?: number | null;
  resolveCharacter?: (token: string) => string;
}): StoryFactProjection {
  const beforeOrder =
    params.beforeOrder !== undefined && params.beforeOrder !== null ? params.beforeOrder : null;
  const sortedActive = [...params.allActiveEvents].sort(
    (a, b) =>
      a.storyOrder - b.storyOrder ||
      a.createdAt.localeCompare(b.createdAt) ||
      a.id.localeCompare(b.id),
  );
  const includedEvents =
    beforeOrder === null
      ? sortedActive
      : sortedActive.filter((item) => item.storyOrder < beforeOrder);

  const props = new Map<string, ProjectedPropState>();
  const knowledge = new Map<string, ProjectedKnowledgeState>();
  const emotions = new Map<string, NonNullable<StoryFactProjection["emotions"]>[number]>();
  const relations = new Map<string, NonNullable<StoryFactProjection["relations"]>[number]>();
  const flashbacks: ProjectedFlashbackEntry[] = [];
  const warnings: string[] = [];

  for (const record of includedEvents) {
    const ev = record.event;
    const provenance = toProvenance(record);

    if (ev.kind === "flashback") {
      flashbacks.push({
        subject: ev.subject,
        object: ev.object,
        holder: ev.holder,
        fromHolder: ev.fromHolder,
        knowers: [...ev.knowers],
        provenance,
      });
      if (record.stale) {
        warnings.push(`闪回事件 ${record.id} 的来源文本已变化，请复核出处。`);
      }
      continue;
    }

    if (ev.kind === "character_emotion" || ev.kind === "character_relation") {
      const state = { sourceId: record.id, stale: record.stale, stateLabel: record.stale ? "待复核" : ev.object };
      if (record.stale) warnings.push("角色状态事件 " + record.id + " 的来源已变化，请复核。");
      const key = JSON.stringify([ev.fromHolder, ev.holder, ev.subject]);
      if (ev.kind === "character_emotion") emotions.set(key, { ...state, subjectCharacterId: ev.holder, emotionKey: ev.subject });
      else relations.set(key, { ...state, fromCharacterId: ev.fromHolder, toCharacterId: ev.holder, relationKey: ev.subject });
      continue;
    }
    if (ev.kind === "knowledge") {
      const subject = ev.subject.trim();
      for (const name of ev.knowers) {
        const character = params.resolveCharacter?.(name) ?? name;
        const key = JSON.stringify([character, subject]);
        const prev = knowledge.get(key);
        const trail = [...(prev?.trail ?? []), provenance];
        if (record.stale) {
          knowledge.set(key, {
            character,
            subject,
            knowsTruth: false,
            status: "unknown",
            provenance,
            trail,
          });
          warnings.push(`知情事件 ${record.id} 的来源文本已变化，「${character}」对「${subject}」的知情状态待复核。`);
        } else {
          knowledge.set(key, {
            character,
            subject,
            knowsTruth: true,
            status: "knows",
            provenance,
            trail,
          });
        }
      }
      continue;
    }

    if (ev.kind === "lie") {
      const subject = ev.subject.trim();
      const liar = ev.fromHolder.trim() || ev.holder.trim() || null;
      for (const name of ev.knowers) {
        const listener = params.resolveCharacter?.(name) ?? name;
        const key = JSON.stringify([listener, subject]);
        const prev = knowledge.get(key);
        const trail = [...(prev?.trail ?? []), provenance];
        if (prev?.knowsTruth) {
          // Already truthfully knows the fact: keep truthful knowledge, append lie to trail for traceability.
          knowledge.set(key, {
            ...prev,
            trail,
          });
        } else {
          // A lie NEVER makes knowsTruth true.
          knowledge.set(key, {
            character: listener,
            subject,
            knowsTruth: false,
            status: record.stale ? "unknown" : "deceived",
            liedBy: record.stale ? null : liar,
            provenance,
            trail,
          });
        }
      }
      if (record.stale) {
        warnings.push(`谎言事件 ${record.id} 的来源文本已变化，请复核出处。`);
      }
      continue;
    }

    // Possession / Handover / Return
    const propKey = ev.object.trim();
    const prev = props.get(propKey);
    const trail = [...(prev?.trail ?? []), provenance];

    if (record.stale) {
      props.set(propKey, {
        object: propKey,
        holder: null,
        hand: "unknown",
        status: "unknown",
        returned: prev?.returned ?? false,
        provenance,
        trail,
      });
      warnings.push(`道具事件 ${record.id} 的来源文本已变化，「${propKey}」当前持有状态待复核。`);
      continue;
    }

    if (ev.kind === "possession") {
      const nextHolder = ev.holder.trim() || null;
      if (prev && prev.status === "known" && prev.holder && nextHolder && prev.holder !== nextHolder) {
        const note = `道具「${propKey}」在缺少转手/归还事件的情况下，由「${prev.holder}」变为「${nextHolder}」持有。`;
        props.set(propKey, {
          object: propKey,
          holder: null,
          hand: "unknown",
          status: "conflict",
          returned: false,
          provenance,
          trail,
          conflictNote: note,
        });
        warnings.push(note);
      } else {
        props.set(propKey, {
          object: propKey,
          holder: nextHolder,
          hand: ev.hand,
          status: nextHolder ? "known" : "unknown",
          returned: false,
          provenance,
          trail,
        });
      }
      continue;
    }

    if (ev.kind === "handover") {
      const fromHolder = ev.fromHolder.trim();
      const nextHolder = ev.holder.trim() || null;
      if (prev && prev.status === "conflict") {
        const note = `道具「${propKey}」前序持有存在冲突，无法确认由「${fromHolder}」转手给「${nextHolder ?? "未知"}」。`;
        props.set(propKey, {
          object: propKey,
          holder: null,
          hand: "unknown",
          status: "conflict",
          returned: false,
          provenance,
          trail,
          conflictNote: note,
        });
        warnings.push(note);
      } else if (prev && prev.status === "known" && fromHolder && prev.holder !== fromHolder) {
        const note = `转手事件 ${record.id} 声明由「${fromHolder}」交出「${propKey}」，但当前已知持有人为「${prev.holder}」。`;
        props.set(propKey, {
          object: propKey,
          holder: null,
          hand: "unknown",
          status: "conflict",
          returned: false,
          provenance,
          trail,
          conflictNote: note,
        });
        warnings.push(note);
      } else {
        props.set(propKey, {
          object: propKey,
          holder: nextHolder,
          hand: ev.hand,
          status: nextHolder ? "known" : "unknown",
          returned: false,
          provenance,
          trail,
        });
      }
      continue;
    }

    if (ev.kind === "return") {
      const fromHolder = ev.fromHolder.trim();
      const nextHolder = ev.holder.trim() || null;
      if (prev && prev.status === "conflict") {
        const note = `道具「${propKey}」前序持有存在冲突，无法确认由「${fromHolder}」归还给「${nextHolder ?? "未知"}」。`;
        props.set(propKey, {
          object: propKey,
          holder: null,
          hand: "unknown",
          status: "conflict",
          returned: false,
          provenance,
          trail,
          conflictNote: note,
        });
        warnings.push(note);
      } else if (prev && prev.status === "known" && fromHolder && prev.holder !== fromHolder) {
        const note = `归还事件 ${record.id} 声明由「${fromHolder}」归还「${propKey}」，但当前已知持有人为「${prev.holder}」。`;
        props.set(propKey, {
          object: propKey,
          holder: null,
          hand: "unknown",
          status: "conflict",
          returned: false,
          provenance,
          trail,
          conflictNote: note,
        });
        warnings.push(note);
      } else {
        props.set(propKey, {
          object: propKey,
          holder: nextHolder,
          hand: ev.hand,
          status: nextHolder ? "known" : "unknown",
          returned: true,
          provenance,
          trail,
        });
      }
    }
  }

  return {
    projectId: params.projectId,
    branch: params.branch,
    beforeOrder,
    events: includedEvents,
    allActiveEvents: sortedActive,
    history: params.history ?? [],
    props: [...props.values()],
    knowledge: [...knowledge.values()],
    emotions: [...emotions.values()], relations: [...relations.values()],
    flashbacks,
    warnings,
  };
}
