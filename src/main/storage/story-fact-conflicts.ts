import { resolveShotContinuityPlan } from "../../shared/shot-seam-helpers";
import type { ProjectWorkspace, Shot } from "../../shared/types/domain";
import type { StoryFactConflict, StoryFactExceptionAck, StoryFactProjection, StoryFactProvenance } from "../../shared/types/story-facts";

export function entityTokenSet(ws: ProjectWorkspace, raw: string): Set<string> {
  const out = new Set<string>();
  const trimmed = raw.trim();
  if (!trimmed) return out;
  out.add(trimmed);
  for (const asset of ws.assets) {
    if (asset.id === trimmed || asset.name === trimmed) {
      out.add(asset.id);
      out.add(asset.name);
    }
  }
  return out;
}

export function entitiesMatch(ws: ProjectWorkspace, a: string, b: string): boolean {
  const setA = entityTokenSet(ws, a);
  const setB = entityTokenSet(ws, b);
  for (const token of setA) {
    if (setB.has(token)) return true;
  }
  return false;
}

export function displayEntity(ws: ProjectWorkspace, raw: string): string {
  const match = ws.assets.find((asset) => asset.id === raw);
  return match ? match.name : raw;
}

export function formatProvenanceShort(ws: ProjectWorkspace, prov: StoryFactProvenance | null): string {
  if (!prov) return "无具体出处";
  const ep = ws.episodes.find((e) => e.id === prov.sourceEpisodeId)?.title ?? prov.sourceEpisodeId;
  const scene = prov.sourceSceneId
    ? ws.scenes.find((s) => s.id === prov.sourceSceneId)?.title ?? prov.sourceSceneId
    : null;
  const loc = scene ? `${ep} / ${scene}` : ep;
  return `${loc}（序#${prov.storyOrder}，出处：“${prov.evidence.slice(0, 40)}”）`;
}

export function collectShotSpeakers(
  ws: ProjectWorkspace,
  shot: Shot,
): Array<{ primaryName: string; tokens: Set<string>; text: string }> {
  const segments: Array<{ primaryName: string; tokens: Set<string>; text: string }> = [];
  const primaryText = [shot.dialogue, shot.subtitle].filter((t) => t.trim()).join(" ");
  if (primaryText && (shot.speaker.trim() || shot.speakerAssetId)) {
    const tokens = new Set<string>();
    if (shot.speaker.trim()) {
      for (const t of entityTokenSet(ws, shot.speaker)) tokens.add(t);
    }
    if (shot.speakerAssetId) {
      for (const t of entityTokenSet(ws, shot.speakerAssetId)) tokens.add(t);
    }
    const primaryName =
      shot.speaker.trim() ||
      (shot.speakerAssetId ? displayEntity(ws, shot.speakerAssetId) : "");
    if (primaryName) {
      segments.push({ primaryName, tokens, text: primaryText });
    }
  }
  for (const turn of shot.dialogueTurns ?? []) {
    if (!turn.text.trim()) continue;
    const tokens = new Set<string>();
    if (turn.speaker.trim()) {
      for (const t of entityTokenSet(ws, turn.speaker)) tokens.add(t);
    }
    if (turn.speakerAssetId) {
      for (const t of entityTokenSet(ws, turn.speakerAssetId)) tokens.add(t);
    }
    const primaryName =
      turn.speaker.trim() ||
      (turn.speakerAssetId ? displayEntity(ws, turn.speakerAssetId) : "");
    if (primaryName) {
      segments.push({ primaryName, tokens, text: turn.text });
    }
  }
  return segments;
}

export function evaluateStoryFactConflicts(
  ws: ProjectWorkspace,
  shot: Shot,
  projection: StoryFactProjection,
  acknowledgedExceptions: ReadonlyArray<StoryFactExceptionAck>,
): StoryFactConflict[] {
  const ackByKey = new Map(acknowledgedExceptions.map((ack) => [ack.conflictKey, ack]));
  const conflicts: StoryFactConflict[] = [];
  const seenKeys = new Set<string>();

  const pushConflict = (
    conflict: Omit<StoryFactConflict, "acknowledged" | "acknowledgedReason">,
  ) => {
    if (seenKeys.has(conflict.key)) return;
    seenKeys.add(conflict.key);
    const ack = ackByKey.get(conflict.key);
    conflicts.push({
      ...conflict,
      acknowledged: Boolean(ack),
      ...(ack ? { acknowledgedReason: ack.reason } : {}),
    });
  };

  // 1. Prop possession checks against continuityIn.propHolders and bound props
  const continuityIn = resolveShotContinuityPlan(shot)?.continuityIn;
  for (const obs of continuityIn?.propHolders ?? []) {
    const matchedProp = projection.props.find((prop) => entitiesMatch(ws, prop.object, obs.propName));
    if (!matchedProp) continue;
    const propLabel = displayEntity(ws, matchedProp.object);
    if (matchedProp.status === "conflict") {
      pushConflict({
        key: `prop:${matchedProp.object}:projection_conflict`,
        kind: "projection_conflict",
        summary: `道具「${propLabel}」在分支「${projection.branch}」投影中存在持有冲突：${matchedProp.conflictNote ?? "请核对交接记录"}（${formatProvenanceShort(ws, matchedProp.provenance)}）。`,
        expected: "无冲突持有链",
        actual: obs.holder,
        provenance: matchedProp.provenance,
      });
      continue;
    }
    if (matchedProp.status === "known" && matchedProp.holder) {
      const expectedHolder = displayEntity(ws, matchedProp.holder);
      if (!entitiesMatch(ws, matchedProp.holder, obs.holder)) {
        pushConflict({
          key: `prop:${matchedProp.object}:holder`,
          kind: "prop_holder",
          summary: `道具「${propLabel}」持有人冲突：按投影应由「${expectedHolder}」持有（${formatProvenanceShort(ws, matchedProp.provenance)}），当前镜头入态写为「${obs.holder}」。`,
          expected: expectedHolder,
          actual: obs.holder,
          provenance: matchedProp.provenance,
        });
      } else if (
        matchedProp.hand !== "unknown" &&
        obs.hand &&
        obs.hand !== "unknown" &&
        obs.hand !== matchedProp.hand
      ) {
        pushConflict({
          key: `prop:${matchedProp.object}:hand`,
          kind: "prop_holder",
          summary: `道具「${propLabel}」持握手别冲突：按投影应为 ${matchedProp.hand}（${formatProvenanceShort(ws, matchedProp.provenance)}），当前镜头入态写为 ${obs.hand}。`,
          expected: matchedProp.hand,
          actual: obs.hand,
          provenance: matchedProp.provenance,
        });
      }
    }
  }

  for (const propId of shot.propAssetIds ?? []) {
    const matchedProp = projection.props.find((prop) => entitiesMatch(ws, prop.object, propId));
    if (!matchedProp) continue;
    const propLabel = displayEntity(ws, matchedProp.object);
    if (matchedProp.status === "conflict") {
      pushConflict({
        key: `prop:${matchedProp.object}:projection_conflict`,
        kind: "projection_conflict",
        summary: `本镜绑定道具「${propLabel}」在分支「${projection.branch}」投影中存在持有冲突（${formatProvenanceShort(ws, matchedProp.provenance)}）。`,
        expected: "有效持有链",
        actual: "投影冲突",
        provenance: matchedProp.provenance,
      });
    } else if (matchedProp.status === "known" && matchedProp.holder && shot.visualPrompt.trim()) {
      const expectedHolder = displayEntity(ws, matchedProp.holder);
      // Detect explicit prompt wording attributing prop possession to a different character
      for (const asset of ws.assets) {
        if (asset.kind !== "character") continue;
        if (entitiesMatch(ws, matchedProp.holder, asset.id)) continue;
        const holdPattern = new RegExp(
          `${asset.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[^。！？\\n]{0,8}(?:拿着|手持|握着|举着|掏出|拿出|递出)[^。！？\\n]{0,8}${propLabel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`,
        );
        if (holdPattern.test(shot.visualPrompt)) {
          pushConflict({
            key: `prop:${matchedProp.object}:holder`,
            kind: "prop_holder",
            summary: `镜头画面描述「${asset.name}」持有「${propLabel}」，但按分支「${projection.branch}」投影当前持有人应为「${expectedHolder}」（${formatProvenanceShort(ws, matchedProp.provenance)}）。`,
            expected: expectedHolder,
            actual: asset.name,
            provenance: matchedProp.provenance,
          });
          break;
        }
      }
    }
  }

  // 2. Character dialogue knowledge checks (detects speaking about facts the speaker does not truthfully know, including lies)
  const subjectsMap = new Map<string, typeof projection.knowledge>();
  for (const entry of projection.knowledge) {
    if (entry.subject.trim().length < 2) continue;
    const list = subjectsMap.get(entry.subject) ?? [];
    list.push(entry);
    subjectsMap.set(entry.subject, list);
  }

  const speakers = collectShotSpeakers(ws, shot);
  for (const segment of speakers) {
    for (const [subject, entries] of subjectsMap.entries()) {
      if (!segment.text.includes(subject)) continue;
      const speakerEntries = entries.filter((entry) =>
        [...segment.tokens].some((tok) => entitiesMatch(ws, entry.character, tok)),
      );
      if (speakerEntries.some((entry) => entry.knowsTruth)) {
        continue;
      }
      const deceivedEntry = speakerEntries.find((entry) => entry.status === "deceived");
      if (deceivedEntry) {
        pushConflict({
          key: `knowledge:${segment.primaryName}:${subject}`,
          kind: "character_knowledge",
          summary: `角色「${segment.primaryName}」在台词中提及「${subject}」，但按分支「${projection.branch}」时间点投影该角色仅听过谎言、知情未成立（${formatProvenanceShort(ws, deceivedEntry.provenance)}）。`,
          expected: "未获知真相（曾被欺骗）",
          actual: `台词提及「${subject}」`,
          provenance: deceivedEntry.provenance,
        });
      } else {
        const refEntry = entries.find((entry) => entry.knowsTruth) ?? entries[0]!;
        pushConflict({
          key: `knowledge:${segment.primaryName}:${subject}`,
          kind: "character_knowledge",
          summary: `角色「${segment.primaryName}」在台词中提及「${subject}」，但按分支「${projection.branch}」时间点投影该角色尚未获知该事实（参考出处：${formatProvenanceShort(ws, refEntry.provenance)}）。`,
          expected: "角色未知情",
          actual: `台词提及「${subject}」`,
          provenance: refEntry.provenance,
        });
      }
    }
  }

  return conflicts;
}
