import { propIdentity } from "../../shared/prop-identity";
import { createHash } from "node:crypto";
import { resolveStoryEntityLabel } from "../../shared/story-fact-prompt";
import { resolveShotContinuityPlan } from "../../shared/shot-seam-helpers";
import type { ProjectWorkspace, Shot } from "../../shared/types/domain";
import type { StoryFactConflict, StoryFactExceptionAck, StoryFactProjection, StoryFactProvenance } from "../../shared/types/story-facts";

export function entityTokenSet(ws: ProjectWorkspace, raw: string): Set<string> {
  const out = new Set<string>();
  const trimmed = raw.trim();
  if (!trimmed) return out;
  const exact = ws.assets.find(asset => asset.id === trimmed);
  const matches = ws.assets.filter(asset => asset.name === trimmed);
  if (exact) out.add(exact.id);
  else if (matches.length < 2) out.add(matches[0]?.id ?? trimmed);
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
  return resolveStoryEntityLabel(raw, ws.assets);
}

export function formatProvenanceShort(ws: ProjectWorkspace, prov: StoryFactProvenance | null): string {
  if (!prov) return "无具体出处";
  const ep = ws.episodes.find((e) => e.id === prov.sourceEpisodeId)?.title ?? prov.sourceEpisodeId;
  const scene = prov.sourceSceneId
    ? ws.scenes.find((s) => s.id === prov.sourceSceneId)?.title ?? prov.sourceSceneId
    : null;
  const shot = prov.sourceShotId
    ? ws.shots.find(s => s.id === prov.sourceShotId)?.title ?? prov.sourceShotId
    : null;
  const loc = [ep, scene, shot, prov.sourceTakeId].filter(Boolean).join(" / ");
  return `${loc}（序#${prov.storyOrder}，出处：“${prov.evidence.slice(0, 40)}”）`;
}

export function collectShotSpeakers(
  ws: ProjectWorkspace,
  shot: Shot,
): Array<{ primaryName: string; tokens: Set<string>; text: string }> {
  const segments: Array<{ primaryName: string; tokens: Set<string>; text: string }> = [];
  // Aggregate subtitle/dialogue often contains all turns. Attribute a line
  // once, to its explicit speaker ID, never to every matching display name.
  const turns = (shot.dialogueTurns ?? []).filter(turn => turn.text.trim());
  const primaryText = turns.length ? "" : [shot.dialogue, shot.subtitle].filter((t) => t.trim()).join(" ");
  if (primaryText && (shot.speaker.trim() || shot.speakerAssetId)) {
    const identity = shot.speakerAssetId || shot.speaker.trim();
    const tokens = entityTokenSet(ws, identity);
    const primaryName = displayEntity(ws, identity);
    if (primaryName) {
      segments.push({ primaryName, tokens, text: primaryText });
    }
  }
  for (const turn of turns) {
    const identity = turn.speakerAssetId || turn.speaker.trim();
    const tokens = entityTokenSet(ws, identity);
    const primaryName = displayEntity(ws, identity);
    if (primaryName) {
      segments.push({ primaryName, tokens, text: turn.text });
    }
  }
  return segments;
}

export function storyFactScopeDigest(ws: ProjectWorkspace, shot: Shot, projection: StoryFactProjection) {
  return createHash("sha256").update(JSON.stringify({
    projectId: ws.project.id, shotId: shot.id, episodeId: shot.episodeId, sceneId: shot.sceneId,
    branch: projection.branch, beforeOrder: projection.beforeOrder,
    events: projection.events.map(e => [e.id, e.storyOrder, e.event, e.sourceDigest, e.stale]),
    visualPrompt: shot.visualPrompt, dialogue: shot.dialogue, subtitle: shot.subtitle,
    speaker: shot.speaker, speakerAssetId: shot.speakerAssetId, propAssetIds: shot.propAssetIds,
    dialogueTurns: shot.dialogueTurns?.map(t => [t.speaker, t.speakerAssetId, t.text]),
    continuityIn: resolveShotContinuityPlan(shot)?.continuityIn,
  })).digest("hex");
}

export function evaluateStoryFactConflicts(
  ws: ProjectWorkspace,
  shot: Shot,
  projection: StoryFactProjection,
  acknowledgedExceptions: ReadonlyArray<StoryFactExceptionAck>,
  scope = storyFactScopeDigest(ws, shot, projection),
): StoryFactConflict[] {
  const ackByKey = new Map(acknowledgedExceptions.map((ack) => [ack.conflictKey, ack]));
  const conflicts: StoryFactConflict[] = [];
  const seenKeys = new Set<string>();

  const pushConflict = (
    conflict: Omit<StoryFactConflict, "acknowledged" | "acknowledgedReason">,
  ) => {
    const key = conflict.kind + ":" + createHash("sha256").update(scope).update(JSON.stringify(conflict)).digest("hex");
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    const ack = ackByKey.get(key);
    conflicts.push({
      ...conflict,
      key,
      acknowledged: Boolean(ack),
      ...(ack ? { acknowledgedReason: ack.reason } : {}),
    });
  };

  // 1. Prop possession checks against continuityIn.propHolders and bound props
  const continuityIn = resolveShotContinuityPlan(shot)?.continuityIn;
  const ids = propIdentity(ws.assets);
  for (const raw of continuityIn?.propHolders ?? []) {
    const obs = ids.ownership(raw);
    if (!obs) {
      pushConflict({ key: "prop:" + raw.propName, kind: "prop_holder", provenance: null,
        expected: "唯一可核实的道具及持有人", actual: raw.holder,
        summary: "道具「" + raw.propName + "」或持有人同名或 ID 已失效，请核对归属。" });
      continue;
    }
    const matchedProp = projection.props.find((prop) => entitiesMatch(ws, prop.object, obs.propAssetId ?? obs.propName));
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
      if (!entitiesMatch(ws, matchedProp.holder, obs.holderAssetId ?? obs.holder)) {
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
        if (ws.assets.some(other => other.kind === "character" && other.id !== asset.id && other.name === asset.name)) continue;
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
  for (const record of projection.allActiveEvents) {
    const event = record.event;
    if (event.basis !== "adopted" || !record.stale ||
        (projection.beforeOrder !== null && record.storyOrder >= projection.beforeOrder)) continue;
    if (event.sourceShotId !== shot.id &&
        !shot.propAssetIds?.some(id => entitiesMatch(ws, event.object, id)) &&
        !continuityIn?.propHolders?.some(item => entitiesMatch(ws, event.object, item.propAssetId ?? item.propName)) &&
        !(event.subject && speakers.some(line => line.text.includes(event.subject)))) continue;
    pushConflict({
      key: record.id, kind: "source_stale", expected: "有效的已采用画面依据", actual: "采用版本或来源变化",
      summary: `故事序 #${record.storyOrder} 的已采用画面依据已变化，未计入当前投影，请复核出处。`,
      provenance: {
        eventId: record.id, branch: record.branch, storyOrder: record.storyOrder, kind: event.kind,
        sourceEpisodeId: event.sourceEpisodeId, sourceSceneId: event.sourceSceneId,
        sourceShotId: event.sourceShotId, sourceTakeId: event.sourceTakeId, basis: event.basis,
        evidence: event.evidence, stale: true,
      },
    });
  }
  for (const segment of speakers) {
    // If the only matching evidence is a memory or a later discovery, flag
    // the line for review without surfacing future events as current facts.
    const missing = new Set<string>();
    for (const record of projection.allActiveEvents) {
      const { kind, subject, knowers } = record.event;
      const later = projection.beforeOrder !== null && record.storyOrder >= projection.beforeOrder;
      if (record.event.basis === "inference" || record.stale || (kind !== "knowledge" && kind !== "flashback") ||
          (kind === "knowledge" ? !later : later) || subject.length < 2 ||
          subjectsMap.has(subject) || missing.has(subject) || !segment.text.includes(subject) ||
          !knowers.some(name => [...segment.tokens].some(token => entitiesMatch(ws, name, token)))) continue;
      missing.add(subject);
      const basis = later ? "知情记录在当前故事时间点之后" : "仅在回忆中有知情记录";
      pushConflict({
        key: JSON.stringify([record.id, record.sourceDigest, segment.primaryName, subject]),
        kind: "character_knowledge", provenance: null, expected: "当前知情尚无依据", actual: `台词提及「${subject}」`,
        summary: `角色「${segment.primaryName}」提及「${subject}」，但${basis}，请核对本镜是否为刻意安排。`,
      });
    }
    for (const { subject, provenance } of projection.truths ?? []) {
      if (subject.length < 2 || missing.has(subject) || subjectsMap.has(subject) || !segment.text.includes(subject)) continue;
      missing.add(subject);
      pushConflict({
        key: JSON.stringify(["truth", provenance.eventId, segment.primaryName]),
        kind: "character_knowledge", provenance, expected: "须另有角色知情依据", actual: segment.primaryName,
        summary: `「${subject}」是故事真相，尚无「${segment.primaryName}」已知情的依据（${formatProvenanceShort(ws, provenance)}）。`,
      });
    }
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
