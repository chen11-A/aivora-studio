import { createHash, randomUUID } from "node:crypto";
import { decide } from "../director/decisions";
import { bindCard } from "../film/feedback";
import type { AssetCandidate, DirectorProposal, FilmCommand, FilmOutline, FilmState, FilmVariant, ScriptSource } from "../film/types";
import { byId, currentOutline, plannedReferencesCurrent, validateDirectorProposal, validateFilmOutline } from "../film/validation";
import { canonicalJson, detached } from "./json";
import type { ProjectContent, ProjectScene, ProjectShot } from "./types";

function digest(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function scriptSource(text: string, id: string = randomUUID()): ScriptSource {
  return { id, sha256: digest(text), text };
}

export function initialFilm(scriptText: string): FilmState {
  const source = scriptSource(scriptText);
  return {
    scriptRevision: source.id, scriptSources: [source], previousOutlines: [],
    proposals: [], variants: [], candidates: [], adoptions: [],
  };
}

function sourceFor(film: FilmState, id: string): ScriptSource {
  const source = film.scriptSources.find((entry) => entry.id === id);
  if (!source) throw new Error("原文修订不存在。");
  return source;
}

function outlineFor(film: FilmState, id: string, revision: string): FilmOutline {
  const outline = [film.outline, ...film.previousOutlines].find((entry) => entry?.id === id);
  if (!outline || outline.scriptRevision !== revision) throw new Error("提纲修订不存在或已变化。");
  return outline;
}

function validateVariant(film: FilmState, variant: FilmVariant): void {
  const outline = outlineFor(film, variant.outlineId, variant.scriptRevision);
  if (!outline.entities.some((entity) => entity.id === variant.entityId) ||
      typeof variant.name !== "string" || !variant.name.trim() ||
      (variant.description !== undefined && typeof variant.description !== "string")) throw new Error("资产变体身份或名称无效。");
}

function validateCandidate<T>(content: ProjectContent<T>, candidate: AssetCandidate): void {
  const outline = outlineFor(content.film, candidate.outlineId, candidate.scriptRevision);
  if (!outline.entities.some((entity) => entity.id === candidate.entityId)) throw new Error("候选素材的身份不存在。");
  if (typeof candidate.role !== "string" || !candidate.role.trim()) throw new Error("候选参考用途无效。");
  if (candidate.variantId !== undefined && !content.film.variants.some((variant) =>
    variant.id === candidate.variantId && variant.entityId === candidate.entityId &&
    variant.scriptRevision === candidate.scriptRevision && variant.outlineId === candidate.outlineId)) {
    throw new Error("候选素材的变体身份或修订无效。");
  }
  const asset = content.assets.find((item) => item.id === candidate.assetId);
  if (!asset || asset.kind !== "image") throw new Error("参考候选必须指向已导入的图像素材。");
}

/** Validate both active and archived bases; historical adoption is retained but not current. */
export function validateFilmState<T>(content: ProjectContent<T>): void {
  const film = content.film;
  if (!film || sourceFor(film, film.scriptRevision).text !== content.project.scriptText) {
    throw new Error("工程原文与修订不一致。");
  }
  for (const source of byId(film.scriptSources, "原文修订").values()) {
    if (typeof source.text !== "string" || source.sha256 !== digest(source.text)) throw new Error("原文摘要不一致。");
  }
  const outlines = film.outline ? [...film.previousOutlines, film.outline] : film.previousOutlines;
  for (const outline of byId(outlines, "剧本提纲").values()) {
    // Old archives remain readable. Authoring and dispatch use strict current-outline validation.
    validateFilmOutline(outline, sourceFor(film, outline.scriptRevision).text, true);
    for (const scene of outline.scenes) {
      if (!content.scenes.some((stored) => stored.id === scene.id && stored.episodeId === scene.episodeId)) {
        throw new Error("剧本提纲引用不存在的工程场次。");
      }
    }
  }
  const proposals = byId(film.proposals, "导演提案");
  for (const proposal of proposals.values()) {
    validateDirectorProposal(outlineFor(film, proposal.outlineId, proposal.scriptRevision), proposal);
  }
  if (film.adoptedProposalId !== undefined) {
    const proposal = proposals.get(film.adoptedProposalId);
    if (!proposal || proposal.shots.some((shot) => !content.shots.some(
      (stored) => stored.id === shot.id && stored.sceneId === shot.sceneId,
    ))) throw new Error("采用的导演提案镜头不存在。");
  }
  for (const variant of byId(film.variants, "资产变体").values()) validateVariant(film, variant);
  const candidates = byId(film.candidates, "参考候选");
  for (const candidate of candidates.values()) validateCandidate(content, candidate);
  for (const proposal of proposals.values()) {
    const review=proposal.review;
    if(!review)continue;
    if(digest(canonicalJson(review.references))!==review.referenceDigest)throw Error("导演审查参考目录摘要不一致。");
    for(const unit of review.unitRequests??[]){
      const offered=unit.offeredReferenceCandidateIds.map(id=>review.references.find(ref=>ref.candidateId===id)!);
      if(digest(canonicalJson(offered))!==unit.referenceDigest)throw Error("导演审查单元参考目录摘要不一致。");
    }
    for(const ref of review.references){
      const candidate=candidates.get(ref.candidateId),asset=content.assets.find(item=>item.id===ref.assetId);
      if(!candidate||candidate.entityId!==ref.entityId||candidate.assetId!==ref.assetId||candidate.role!==ref.role||
        candidate.variantId!==ref.variantId||candidate.outlineId!==proposal.outlineId||candidate.scriptRevision!==proposal.scriptRevision||
        !asset||asset.kind!=="image"||asset.sha256!==ref.sha256)throw Error("导演审查参考与原始候选或素材摘要不一致。");
    }
    if(review.sourceProposalId!==proposal.id){
      const source=proposals.get(review.sourceProposalId);
      const unchanged=(entry:DirectorProposal)=>entry.shots.map(({durationTick:_duration,...shot})=>shot);
      if(!source?.review||source.review.sourceProposalId!==source.id||source.outlineId!==proposal.outlineId||
        source.scriptRevision!==proposal.scriptRevision||canonicalJson(source.review)!==canonicalJson(review)||
        canonicalJson(unchanged(source))!==canonicalJson(unchanged(proposal)))throw Error("人工调整计划的审查来源不一致。");
    }
  }
  if (!Array.isArray(film.adoptions)) throw new Error("参考采用记录无效。");
  const slots = new Set<string>();
  for (const adoption of film.adoptions) {
    const candidate = candidates.get(adoption.candidateId);
    const slot = canonicalJson([adoption.entityId, adoption.role, adoption.variantId ?? null]);
    if (!candidate || candidate.entityId !== adoption.entityId || candidate.role !== adoption.role || candidate.variantId !== adoption.variantId || slots.has(slot)) {
      throw new Error("参考采用记录不一致。");
    }
    slots.add(slot);
  }
}

function immutableAppend<T extends { id: string }>(items: T[], item: T): boolean {
  const existing = items.find((entry) => entry.id === item.id);
  if (existing) {
    if (canonicalJson(existing) !== canonicalJson(item)) throw new Error("不可变记录 ID 已绑定其他内容。");
    return false;
  }
  items.push(detached(item));
  return true;
}

function mergeScene(scenes: ProjectScene[], scene: ProjectScene): void {
  const existing = scenes.find((entry) => entry.id === scene.id);
  if (!existing) scenes.push(detached(scene));
  else {
    if (existing.episodeId !== scene.episodeId) throw new Error("场次 ID 已属于其他分集。");
    Object.assign(existing, detached(scene));
  }
}

function mergeShot(shots: ProjectShot[], shot: ProjectShot): void {
  const existing = shots.find((entry) => entry.id === shot.id);
  if (!existing) shots.push({ id: shot.id, sceneId: shot.sceneId, title: shot.title });
  else {
    if (existing.sceneId !== shot.sceneId) throw new Error("镜头 ID 已属于其他场次。");
    existing.title = shot.title;
  }
}

/** Internal history restores only the film bundle, leaving media and timeline untouched. */
export interface FilmBundle {
  film: FilmState;
  scriptText: string;
  scenes: ProjectScene[];
  shots: ProjectShot[];
}
export function filmBundle<T>(content: ProjectContent<T>): FilmBundle {
  return detached({ film: content.film, scriptText: content.project.scriptText, scenes: content.scenes, shots: content.shots });
}
export function restoreFilmBundle<T>(content: ProjectContent<T>, bundle: FilmBundle): void {
  const copy = detached(bundle);
  content.film = copy.film;
  content.project.scriptText = copy.scriptText;
  content.scenes = copy.scenes;
  content.shots = copy.shots;
}

export function changeScript<T>(content: ProjectContent<T>, text: string, revisionId: string): boolean {
  if (content.project.scriptText === text) return false;
  immutableAppend(content.film.scriptSources, scriptSource(text, revisionId));
  content.film.scriptRevision = revisionId;
  content.project.scriptText = text;
  // Retain old outline, plan, references and timeline. They are visible but stale against the new source.
  return true;
}

export function applyFilmCommand<T>(content: ProjectContent<T>, command: FilmCommand): boolean {
  const film = content.film;
  switch (command.type) {
    case "setFilmOutline": {
      const outline = command.outline;
      if (outline.scriptRevision !== film.scriptRevision) throw new Error("剧本提纲基准修订已变化。");
      validateFilmOutline(outline, content.project.scriptText);
      if (film.outline?.id === outline.id) {
        if (canonicalJson(film.outline) !== canonicalJson(outline)) throw new Error("不可变提纲 ID 已绑定其他内容。");
        return false;
      }
      if (film.previousOutlines.some((previous) => previous.id === outline.id)) throw new Error("提纲 ID 已用于历史修订。");
      if (film.outline) film.previousOutlines.push(film.outline);
      film.outline = detached(outline);
      for (const scene of outline.scenes) mergeScene(content.scenes, scene);
      return true;
    }
    case "addDirectorProposal": {
      validateDirectorProposal(currentOutline(film), command.proposal);
      return immutableAppend(film.proposals, command.proposal);
    }
    case "adoptDirectorProposal": {
      const proposal = film.proposals.find((entry) => entry.id === command.proposalId);
      if (!proposal) throw new Error("导演提案不存在。");
      validateDirectorProposal(currentOutline(film), proposal);
      if (film.adoptedProposalId === proposal.id) return false;
      if(!plannedReferencesCurrent(film,proposal))throw Error("计划选中的参考版本已变化，请重新审查候选；不会自动替换参考。");
      for (const shot of proposal.shots) mergeShot(content.shots, shot);
      film.adoptedProposalId = proposal.id;
      // The proposal defines order. Old shots and media remain addressable, timeline is not rewritten.
      return true;
    }
    case "addFilmVariant":
      validateVariant(film, command.variant);
      if (command.variant.scriptRevision !== film.scriptRevision || command.variant.outlineId !== currentOutline(film).id) {
        throw new Error("资产变体基准修订已变化。");
      }
      return immutableAppend(film.variants, command.variant);
    case "addAssetCandidate":
      validateCandidate(content, command.candidate);
      return immutableAppend(film.candidates, command.candidate);
    case "adoptAssetCandidate": {
      const candidate = film.candidates.find((entry) => entry.id === command.candidateId);
      if (!candidate) throw new Error("参考候选不存在。");
      const outline = currentOutline(film);
      if (candidate.scriptRevision !== film.scriptRevision || candidate.outlineId !== outline.id) {
        throw new Error("参考候选基准修订已变化。");
      }
      const position = film.adoptions.findIndex((adoption) =>
        adoption.entityId === candidate.entityId && adoption.role === candidate.role && adoption.variantId === candidate.variantId);
      const adoption = { entityId: candidate.entityId, role: candidate.role, candidateId: candidate.id,
        ...(candidate.variantId === undefined ? {} : { variantId: candidate.variantId }) };
      if (position < 0) film.adoptions.push(adoption);
      else if (film.adoptions[position]?.candidateId === candidate.id) return false;
      else film.adoptions[position] = adoption;
      return true;
    }
    case "directorDecision":
      return decide(content, command.decision, digest);
    case "addDirectorRevisionCard": {
      const card = command.card;
      if (!card || typeof card.id !== "string" || !card.id.trim() || card.templateVersion !== "v1" ||
          !card.shotId.trim() || !card.issueSummary.trim() || !card.actionInstruction.trim()) {
        throw new Error("导演修订卡格式无效。");
      }
      film.revisionCards ??= [];
      return immutableAppend(film.revisionCards, bindCard(content, card));
    }
  }
}
