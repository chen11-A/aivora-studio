import type { DirectorProposal, DirectorReferenceEvidence, FilmEntity, FilmOutline, FilmState } from "./types";
import { approveMatches, checkDialogue } from "./dialogue";
import { validateBeatAction, visitStory } from "./events";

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
export function validateFilmOutline(outline: FilmOutline, source: string, archived = false): void {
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
  const archivedLinear = archived && !outline.beats.some(b => b.recallAfter);
  for (const beat of outline.beats) {
    const order = sceneOrder.get(beat.sceneId);
    if (order === undefined || order < lastScene) throw new Error("剧情节拍场次顺序无效。");
    if (order !== lastScene || beat.recallAfter) state.clear();
    lastScene = order;
    usedScenes.add(beat.sceneId);
    text(beat.text, "剧情节拍文字");
    if (beat.separateShot !== undefined && typeof beat.separateShot !== "boolean") throw Error("独立成镜设置无效。");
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
      if (!source.slice(sourceStart, sourceEnd).includes(beat.text) && !approveMatches(outline, beat, source))
        throw new Error("台词不在对应原文范围内，请逐句批准改编。");
    } else if (beat.kind !== "action" || beat.speakerId !== undefined) {
      throw new Error("剧情节拍类型或说话人无效。");
    }
    refs(beat.characterIds, entities, "character");
    refs(beat.props, entities, "prop");
    for (const [id, value] of Object.entries(beat.stateBefore ?? {})) {
      entityRef(entities, id);
      text(value, "入镜状态");
      if (archivedLinear && state.has(id) && state.get(id) !== value) throw new Error(`场次状态不连续：${id}`);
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
  if (!archived) {
    const first = checkDialogue(outline, source).values().next().value;
    if (first) throw Error(first);
    for (const beat of outline.beats) validateBeatAction(beat);
    visitStory(outline);
  }
}

/** Structural gate only. Speech performance and imagery require actual playback/observations. */
export function validateDirectorProposal(outline: FilmOutline, proposal: DirectorProposal): void {
  text(proposal?.id, "导演提案 ID");
  if (proposal.scriptRevision !== outline.scriptRevision || proposal.outlineId !== outline.id) {
    throw new Error("导演提案基准修订已变化。");
  }
  const entities = byId(outline.entities, "资产身份");
  byId(proposal.shots, "镜头");
  for (const [id, frames] of Object.entries(proposal.guideFrames ?? {}))
    if (!Number.isSafeInteger(frames) || frames <= 0 || !outline.beats.some(b => b.id === id && b.kind === "dialogue"))
      throw Error("计划中的对白时长必须绑定当前完整句。");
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
      if (beat.separateShot && shot.beatIds.length !== 1) throw Error("作者指定独立成镜，禁止与前后节拍合并。");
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
  if (proposal.review !== undefined){validatePlanReview(outline, proposal, entities);validatePlannedSceneLocations(outline,proposal);}
}

function validatePlanReview(outline:FilmOutline,proposal:DirectorProposal,entities:Map<string,FilmEntity>):void {
  const review=proposal.review!;
  const hex=(value:unknown)=>typeof value==="string"&&/^[a-f0-9]{64}$/u.test(value);
  if(!review||(review.unitRequests===undefined?!hex(review.preparedRequestId):review.preparedRequestId!==undefined)||
    !hex(review.referenceDigest)||
    !Array.isArray(review.references)||!Array.isArray(review.shotReferences)||!Array.isArray(review.proposedExpansions)||
    review.shotReferences.length!==proposal.shots.length)throw Error("结构化导演审查记录无效。");
  text(review.sourceProposalId,"审查来源提案 ID");
  const catalog=new Map<string,DirectorReferenceEvidence>();
  for(const ref of review.references){
    text(ref?.candidateId,"审查参考候选 ID");text(ref.assetId,"审查素材 ID");text(ref.role,"审查参考用途");
    if(ref.variantId!==undefined)text(ref.variantId,"审查参考版本");
    entityRef(entities,ref.entityId);
    if(!/^[a-f0-9]{64}$/u.test(ref.sha256)||catalog.has(ref.candidateId))throw Error("审查参考摘要或身份重复。");
    catalog.set(ref.candidateId,ref);
  }
  for(const [index,shot] of proposal.shots.entries()){
    const row=review.shotReferences[index];
    if(!row||row.shotId!==shot.id||!Array.isArray(row.referenceCandidateIds)||
      new Set(row.referenceCandidateIds).size!==row.referenceCandidateIds.length)throw Error("计划镜头参考顺序或重复错误。");
    const selected=row.referenceCandidateIds.map(id=>catalog.get(id));
    if(selected.some(ref=>!ref||!shot.referenceEntityIds.includes(ref.entityId)))throw Error("计划参考不属于当前镜头身份。");
    for(const ref of catalog.values())if(shot.referenceEntityIds.includes(ref.entityId)&&
      !selected.some(chosen=>chosen?.entityId===ref.entityId))throw Error("计划镜头缺少已有身份参考。");
  }
  if(review.unitRequests!==undefined){
    const units=review.unitRequests;
    if(!Array.isArray(units)||!units.length)throw Error("导演审查单元为空。");
    let beatCursor=0,shotCursor=0;const requests=new Set<string>(),offered=new Set<string>();
    for(const unit of units){
      if(!unit||!hex(unit.preparedRequestId)||!hex(unit.compiledRequestId)||!hex(unit.payloadSha256)||!hex(unit.referenceDigest)||
        typeof unit.responseId!=="string"||!unit.responseId.trim()||requests.has(unit.preparedRequestId)||
        !Array.isArray(unit.beatIds)||!unit.beatIds.length||!Array.isArray(unit.offeredReferenceCandidateIds)||
        new Set(unit.offeredReferenceCandidateIds).size!==unit.offeredReferenceCandidateIds.length)throw Error("导演审查单元回执无效。");
      requests.add(unit.preparedRequestId);
      const unitRefs=unit.offeredReferenceCandidateIds.map(id=>catalog.get(id));
      if(unitRefs.some(ref=>!ref))throw Error("导演审查单元参考目录不一致。");
      for(const id of unit.offeredReferenceCandidateIds)offered.add(id);
      const start=beatCursor;
      for(const id of unit.beatIds)if(outline.beats[beatCursor++]?.id!==id)throw Error("导演审查单元节拍遗漏或逆序。");
      let cursor=start;
      while(cursor<beatCursor){
        const shot=proposal.shots[shotCursor],row=review.shotReferences[shotCursor++];
        if(!shot||!row||cursor+shot.beatIds.length>beatCursor||
          row.referenceCandidateIds.some(id=>!unit.offeredReferenceCandidateIds.includes(id)))
          throw Error("计划镜头跨越单元或引用未提供参考。");
        cursor+=shot.beatIds.length;
      }
    }
    if(beatCursor!==outline.beats.length||shotCursor!==proposal.shots.length||offered.size!==catalog.size)
      throw Error("导演审查单元未完整覆盖节拍、镜头和参考。");
  }
  const beats=new Set(outline.beats.map(beat=>beat.id));
  for(const expansion of review.proposedExpansions){
    if(!expansion||!beats.has(expansion.beatId)||!["establish-space","reaction","camera","performance"].includes(expansion.kind))throw Error("计划扩写用途或节拍无效。");
    text(expansion.description,"计划扩写建议");
  }
}

export class PlannedSceneLocationError extends Error {
  constructor(){super("计划镜头引用了与已确认场址不相符的地点；回忆或异地空间需要当前节拍明确状态绑定或独立场次。");}
}
/** A confirmed actual scene may not silently borrow another scene's location.
 * Explicit location state in the current shot's approved beats can describe a
 * legitimate memory/spatial intent; an unconfirmed scene retains timing's
 * existing unknown-location advice. Old/manual proposals are not changed. */
export function validatePlannedSceneLocations(outline:FilmOutline,proposal:DirectorProposal):void{
  const locations=new Set(outline.entities.filter(entity=>entity.kind==="location").map(entity=>entity.id));
  const scenes=new Map(outline.scenes.map(scene=>[scene.id,scene]));
  const beats=new Map(outline.beats.map(beat=>[beat.id,beat]));
  for(const shot of proposal.shots){
    const location=scenes.get(shot.sceneId)?.locationId;
    if(!location)continue;
    const grounded=new Set([location]);
    for(const id of shot.beatIds){
      const beat=beats.get(id)!;
      for(const key of [...Object.keys(beat.stateBefore??{}),...Object.keys(beat.stateAfter??{})])if(locations.has(key))grounded.add(key);
    }
    if(shot.referenceEntityIds.some(id=>locations.has(id)&&!grounded.has(id)))
      throw new PlannedSceneLocationError();
  }
}

/** undefined means old/manual plans without explicit reference-version review.
 * [] is an explicit structured shot with no reference image planned. */
export function plannedReferenceIds(proposal:DirectorProposal,shotId:string):readonly string[]|undefined{
  return proposal.review?.shotReferences.find(row=>row.shotId===shotId)?.referenceCandidateIds;
}
export function plannedReferencesCurrent(film:FilmState,proposal:DirectorProposal,shotId?:string):boolean{
  if(!proposal.review)return true;
  const selected=new Set(currentAssetCandidates(film).map(candidate=>candidate.id));
  return proposal.review.shotReferences.filter(row=>shotId===undefined||row.shotId===shotId)
    .every(row=>row.referenceCandidateIds.every(id=>selected.has(id)));
}

export function currentOutline(film: FilmState): FilmOutline {
  if (!film.outline || film.outline.scriptRevision !== film.scriptRevision) {
    throw new Error("剧本提纲已失效，请先确认当前原文。");
  }
  const source = film.scriptSources.find(s => s.id === film.scriptRevision);
  if (source) validateFilmOutline(film.outline, source.text);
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
