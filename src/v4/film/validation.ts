import type { DirectorProposal, FilmEntity, FilmOutline, FilmState } from "./types";

function text(value: unknown, label: string): asserts value is string {
  if (typeof value !== "string" || !value.trim() || value.includes("\0")) throw new Error(`${label}无效。`);
}

export function byId<T extends { id: string }>(items: readonly T[], label: string): Map<string, T> {
  if (!Array.isArray(items)) throw new Error(`${label}必须为列表。`);
  const result = new Map<string, T>();
  for (const item of items) {
    text(item?.id, label + " ID");
    if (result.has(item.id)) throw new Error(`${label} ID 重复：${item.id}`);
    result.set(item.id, item);
  }
  return result;
}

function entityRef(entities: ReadonlyMap<string, FilmEntity>, id: string, kind?: FilmEntity["kind"]): FilmEntity {
  const entity = entities.get(id);
  if (!entity || (kind && entity.kind !== kind)) throw new Error(`资产身份不存在或类型不符：${id}`);
  return entity;
}

function refs(ids: string[] | undefined, entities: ReadonlyMap<string, FilmEntity>, kind?: FilmEntity["kind"]): void {
  if (ids === undefined) return;
  if (!Array.isArray(ids) || new Set(ids).size !== ids.length) throw new Error("重复或无效的身份引用。");
  for (const id of ids) entityRef(entities, id, kind);
}

/** Validate contextual source ranges and exact dialogue; range coverage is not proof
 * that all action prose was extracted, or that the story was conveyed. */
export function validateFilmOutline(outline: FilmOutline, source: string): void {
  text(outline?.id, "剧本提纲 ID");
  text(outline.scriptRevision, "原文修订");
  const entities = byId(outline.entities, "资产身份");
  const scenes = byId(outline.scenes, "场次");
  byId(outline.beats, "剧情节拍");
  if (!outline.scenes.length || !outline.beats.length) throw new Error("提纲必须包含场次和剧情节拍。");
  for (const entity of entities.values()) {
    text(entity.name, "资产名称");
    if (!["character", "location", "prop"].includes(entity.kind)) throw new Error("资产身份类型无效。");
  }
  for (const scene of scenes.values()) {
    text(scene.title, "场次名称");
    text(scene.episodeId, "场次分集");
    if (scene.locationId !== undefined) entityRef(entities, scene.locationId, "location");
  }
  const sceneOrder = new Map(outline.scenes.map((scene, index) => [scene.id, index]));
  const usedScenes = new Set<string>();
  let lastScene = -1;
  let lastStart = 0;
  let coveredEnd = 0;
  const state = new Map<string, string>();
  for (const beat of outline.beats) {
    const order = sceneOrder.get(beat.sceneId);
    if (order === undefined || order < lastScene) throw new Error("剧情节拍场次顺序无效。");
    if (order !== lastScene) state.clear();
    lastScene = order;
    usedScenes.add(beat.sceneId);
    text(beat.text, "剧情节拍文字");
    const { sourceStart, sourceEnd } = beat;
    if (!Number.isSafeInteger(sourceStart) || !Number.isSafeInteger(sourceEnd) ||
        sourceStart < lastStart || sourceEnd <= sourceStart || sourceEnd > source.length) {
      throw new Error("剧情节拍原文范围无效或逆序。");
    }
    if (sourceStart > coveredEnd && source.slice(coveredEnd, sourceStart).trim()) {
      throw new Error("剧情节拍遗漏原文。");
    }
    lastStart = sourceStart;
    coveredEnd = Math.max(coveredEnd, sourceEnd);
    if (beat.kind === "dialogue") {
      text(beat.speakerId, "说话人");
      entityRef(entities, beat.speakerId, "character");
      if (!source.slice(sourceStart, sourceEnd).includes(beat.text)) throw new Error("台词不在对应原文范围内。");
    } else if (beat.kind !== "action" || beat.speakerId !== undefined) {
      throw new Error("剧情节拍类型或说话人无效。");
    }
    refs(beat.characterIds, entities, "character");
    refs(beat.props, entities, "prop");
    for (const [id, value] of Object.entries(beat.stateBefore ?? {})) {
      entityRef(entities, id);
      text(value, "入镜状态");
      if (state.has(id) && state.get(id) !== value) throw new Error(`场次状态不连续：${id}`);
      state.set(id, value);
    }
    for (const [id, value] of Object.entries(beat.stateAfter ?? {})) {
      entityRef(entities, id);
      text(value, "出镜状态");
      state.set(id, value);
    }
  }
  if (source.slice(coveredEnd).trim()) throw new Error("剧情节拍遗漏原文末尾。");
  if (usedScenes.size !== scenes.size) throw new Error("提纲场次没有剧情节拍。");
}

/** Structural gate only. Speech performance and imagery require actual playback/observations. */
export function validateDirectorProposal(outline: FilmOutline, proposal: DirectorProposal): void {
  text(proposal?.id, "导演提案 ID");
  if (proposal.scriptRevision !== outline.scriptRevision || proposal.outlineId !== outline.id) {
    throw new Error("导演提案基准修订已变化。");
  }
  const entities = byId(outline.entities, "资产身份");
  byId(proposal.shots, "镜头");
  let cursor = 0;
  for (const shot of proposal.shots) {
    text(shot.title, "镜头名称");
    if (!Number.isSafeInteger(shot.durationTick) || shot.durationTick <= 0 ||
        !Array.isArray(shot.beatIds) || !shot.beatIds.length ||
        !Array.isArray(shot.lines) || !Array.isArray(shot.referenceEntityIds)) {
      throw new Error("镜头时长、节拍或台词计划无效。");
    }
    refs(shot.referenceEntityIds, entities);
    const requiredRefs = new Set<string>();
    const locationId = outline.scenes.find((scene) => scene.id === shot.sceneId)?.locationId;
    if (locationId) requiredRefs.add(locationId);
    let lineIndex = 0;
    for (const id of shot.beatIds) {
      const beat = outline.beats[cursor++];
      if (!beat || beat.id !== id || beat.sceneId !== shot.sceneId) {
        throw new Error("镜头节拍漏拍、重复、逆序或场次错配。");
      }
      for (const reference of [
        ...(beat.speakerId ? [beat.speakerId] : []), ...(beat.characterIds ?? []),
        ...(beat.props ?? []), ...Object.keys(beat.stateBefore ?? {}), ...Object.keys(beat.stateAfter ?? {}),
      ]) requiredRefs.add(reference);
      if (beat.kind === "dialogue") {
        const line = shot.lines[lineIndex++];
        if (!line || line.beatId !== beat.id || line.speakerId !== beat.speakerId || line.text !== beat.text) {
          throw new Error("镜头台词漏拍、逆序、文字或说话人错配。");
        }
      }
    }
    if ([...requiredRefs].some((id) => !shot.referenceEntityIds.includes(id))) {
      throw new Error("镜头缺少角色、场景或道具身份引用。");
    }
    if (lineIndex !== shot.lines.length) throw new Error("镜头含多余或错误的台词计划。");
  }
  if (cursor !== outline.beats.length) throw new Error("镜头没有覆盖所有剧情节拍。");
}

export function currentOutline(film: FilmState): FilmOutline {
  if (!film.outline || film.outline.scriptRevision !== film.scriptRevision) {
    throw new Error("剧本提纲已失效，请先确认当前原文。");
  }
  return film.outline;
}

export function currentDirectorProposal(film: FilmState): DirectorProposal | undefined {
  const proposal = film.proposals.find((item) => item.id === film.adoptedProposalId);
  return proposal && film.outline?.scriptRevision === film.scriptRevision &&
    proposal.scriptRevision === film.scriptRevision && proposal.outlineId === film.outline.id ? proposal : undefined;
}

/** Useful to generation preparation: historical choices remain visible, never silently used as current references. */
export function currentAssetCandidates(film: FilmState) {
  if (!film.outline || film.outline.scriptRevision !== film.scriptRevision) return [];
  const outlineId = film.outline.id;
  const selectedIds = new Set(film.adoptions.map((adoption) => adoption.candidateId));
  return film.candidates.filter((candidate) =>
    selectedIds.has(candidate.id) && candidate.scriptRevision === film.scriptRevision && candidate.outlineId === outlineId,
  );
}
