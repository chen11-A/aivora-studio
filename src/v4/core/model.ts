import { applyRoomCut } from "../film/room-cut-apply";
import { applyWriterResult, adoptWriterDraft, repairWriterQuotes } from "./writer-state";
import {emptySceneRemovalIssue} from "./scene-removal";
import { applyProductionCommand, productionBundle, registerShotGroup, removeShotGroup, removeManualTake, restoreProduction, validateProductionState, type ProductionBundle } from "./production-state";
import { applyStageCommand, validateStageState } from "./stage-state";
import type { StageState } from "../stage/types";
import { randomUUID } from "node:crypto";
import { applyFilmCommand, changeScript, filmBundle, restoreFilmBundle, validateFilmState, type FilmBundle } from "./film-state";
import { canonicalJson, detached } from "./json";
import { validateVfrProvenance } from "./provenance";
import type {
  ProjectAsset,
  ProjectCommand,
  ProjectContent,
  ProjectEpisode,
  ProjectScene,
  ProjectShot,
  TimelineValidator,
} from "./types";

export function assertText(value: unknown, label: string, allowEmpty = false): asserts value is string {
  if (typeof value !== "string" || (!allowEmpty && !value.trim()) || value.includes("\0")) {
    throw new Error(`${label}无效。`);
  }
}

function validateEntity(value: { id: string; title: string }, label: string): void {
  if (!value || typeof value !== "object") throw new Error(`${label}无效。`);
  assertText(value.id, `${label} ID`);
  assertText(value.title, `${label}名称`);
}

function indexIds<T extends { id: string }>(rows: T[], label: string): Set<string> {
  if (!Array.isArray(rows)) throw new Error(`${label}必须为列表。`);
  const ids = new Set<string>();
  for (const row of rows) {
    if (!row || typeof row !== "object") throw new Error(`${label}记录无效。`);
    assertText(row.id, `${label} ID`);
    if (ids.has(row.id)) throw new Error(`${label} ID 重复：${row.id}`);
    ids.add(row.id);
  }
  return ids;
}

export function validateAsset(asset: ProjectAsset): void {
  if (!asset || typeof asset !== "object") throw new Error("素材记录无效。");
  assertText(asset.id, "素材 ID");
  assertText(asset.name, "素材名称");
  if (!["video", "audio", "image"].includes(asset.kind)) throw new Error("素材类别无效。");
  if (typeof asset.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(asset.sha256)) {
    throw new Error("素材 SHA-256 无效。");
  }
  if (!Number.isSafeInteger(asset.byteLength) || asset.byteLength <= 0) {
    throw new Error("素材字节数无效。");
  }
  if (
    asset.durationTick !== undefined &&
    (!Number.isSafeInteger(asset.durationTick) || asset.durationTick < 0 || (asset.kind !== "image" && asset.durationTick === 0))
  ) throw new Error("素材时长无效。");
  // This is the Media Contract's managed path, not an arbitrary renderer-supplied disk path.
  if (
    typeof asset.relativePath !== "string" ||
    !new RegExp(`^media/${asset.sha256}\\.[A-Za-z0-9]{1,12}$`).test(asset.relativePath)
  ) throw new Error("素材路径不是工程内的内容寻址路径。");
  validateVfrProvenance(asset);
}

export function validateContent<T>(
  content: ProjectContent<T>,
  validateTimeline?: TimelineValidator<T>,
): void {
  if (!content || typeof content !== "object") throw new Error("工程数据无效。");
  validateEntity(content.project, "工程");
  assertText(content.project.scriptText, "剧本", true);

  const episodeIds = indexIds(content.episodes, "分集");
  const sceneIds = indexIds(content.scenes, "场次");
  indexIds(content.shots, "镜头");
  indexIds(content.assets, "素材");
  for (const episode of content.episodes) validateEntity(episode, "分集");
  for (const scene of content.scenes) {
    validateEntity(scene, "场次");
    assertText(scene.episodeId, "场次所属分集");
    if (!episodeIds.has(scene.episodeId)) throw new Error("场次所属分集不存在。");
  }
  for (const shot of content.shots) {
    validateEntity(shot, "镜头");
    assertText(shot.sceneId, "镜头所属场次");
    if (!sceneIds.has(shot.sceneId)) throw new Error("镜头所属场次不存在。");
  }
  for (const asset of content.assets) validateAsset(asset);
  if (!Object.hasOwn(content, "timeline") || content.timeline === undefined) {
    throw new Error("工程缺少时间线。");
  }
  validateTimeline?.(content.timeline, content.assets);
  validateFilmState(content);
  validateStageState(content);
  validateProductionState(content, validateTimeline);
}

/** Only history playback can use the private inverse commands. */
export type Mutation<T> =
  | ProjectCommand<T>
  | { type: "changeScriptRevision"; scriptText: string; revisionId: string }
  | { type: "restoreProjectRecord"; project: import("./types").ProjectRecord; timeline: T }
  | { type: "restoreShots"; shots: ProjectShot[] }
  | { type: "restoreFilm"; bundle: FilmBundle }
  | { type: "restoreWriterAdoption"; bundle: FilmBundle; stage: StageState }
  | { type: "restoreStage"; stage: StageState }
  | { type: "restoreProduction"; bundle: ProductionBundle<T>; removeManualTakeId?: string; addManualTake?: import("../production").ShotTake }
  | { type: "removeManualTake"; id: string }
  | { type: "removeShotGroup"; groupId: string }
  | { type: "removeEpisode"; id: string }
  | { type: "removeScene"; id: string }
  | { type: "restoreEmptyScene"; scene:ProjectScene; index:number }
  | { type: "removeShot"; id: string }
  | { type: "removeAsset"; id: string }
  | { type: "removeAssets"; ids: string[] };

export interface MutationResult<T> {
  content: ProjectContent<T>;
  inverse: Mutation<T> | null;
}

function append<T extends { id: string }>(
  list: T[],
  value: T,
  label: string,
): void {
  if (!value || typeof value !== "object") throw new Error(`${label}记录无效。`);
  assertText(value.id, `${label} ID`);
  if (list.some((item) => item.id === value.id)) throw new Error(`${label} ID 已存在。`);
  list.push(detached(value));
}

function remove<T extends { id: string }>(list: T[], id: string): T {
  const index = list.findIndex((item) => item.id === id);
  const item = list[index];
  if (!item) throw new Error("历史指向不存在的记录。");
  list.splice(index, 1);
  return item;
}

function sameBlob(a: ProjectAsset, b: ProjectAsset): boolean {
  return (
    a.sha256 === b.sha256 &&
    a.byteLength === b.byteLength &&
    a.kind === b.kind &&
    a.durationTick === b.durationTick
  );
}

/** Successful external job results have durable ownership independent of manual edit history. */
export function durableJobOwnsAsset<T>(content: ProjectContent<T>, id: string): boolean {
  return content.production.jobs.some((job) => job.status === "succeeded" && job.takeId !== undefined &&
    content.production.takes.some((take) => take.id === job.takeId && take.assetId === id));
}

function registerAsset<T>(content: ProjectContent<T>, asset: ProjectAsset): boolean {
  validateAsset(asset);
  const existing = content.assets.find((entry) => entry.id === asset.id);
  if (existing) {
    if (!sameBlob(existing, asset)) throw new Error("素材 ID 已绑定不同的内容。");
    if (asset.provenance !== undefined &&
        canonicalJson(existing.provenance ?? null) !== canonicalJson(asset.provenance)) {
      throw new Error("素材 ID 已登记不同的原始来源，不能覆盖不可变 VFR 来源。");
    }
    return false;
  }
  append(content.assets, asset, "素材");
  return true;
}

function undoAssetRegistration<T>(content: ProjectContent<T>, id: string): ProjectAsset {
  const asset = content.assets.find((entry) => entry.id === id);
  if (!asset) throw new Error("历史指向不存在的素材。");
  // Undo the manual ownership, not the later independent durable job result.
  return durableJobOwnsAsset(content, id) ? asset : remove<ProjectAsset>(content.assets, id);
}

export function applyMutation<T>(source: ProjectContent<T>, mutation: Mutation<T>): MutationResult<T> {
  const content = detached(source);
  let inverse: Mutation<T>;
  switch (mutation.type) {
    case "renameProject":
      assertText(mutation.title, "工程名称");
      if (content.project.title === mutation.title) return { content, inverse: null };
      inverse = { type: "renameProject", title: content.project.title };
      content.project.title = mutation.title;
      break;
    case "setProjectIntent": {
      const intent = mutation.intent;
      if (!intent || !["16:9", "9:16"].includes(intent.aspectRatio) ||
          typeof intent.primaryLanguage !== "string" || !intent.primaryLanguage.trim() ||
          typeof intent.visualStyle !== "string" || typeof intent.seriesMode !== "boolean" ||
          !Array.isArray(intent.seriesFacts) ||
          (intent.targetDurationSec !== undefined && (!Number.isFinite(intent.targetDurationSec) || intent.targetDurationSec <= 0))) {
        throw new Error("制作意图配置无效。");
      }
      const nextTimeline = mutation.timeline !== undefined ? detached(mutation.timeline) : content.timeline;
      if (canonicalJson(content.project.intent ?? null) === canonicalJson(intent) &&
          canonicalJson(content.timeline) === canonicalJson(nextTimeline)) {
        return { content, inverse: null };
      }
      inverse = { type: "restoreProjectRecord", project: detached(content.project), timeline: detached(content.timeline) };
      content.project.intent = detached(intent);
      content.timeline = nextTimeline;
      break;
    }
    case "setCharacterVoice": {
      const profile = mutation.profile;
      assertText(profile?.entityId, "角色身份 ID");
      assertText(profile?.voiceName, "角色声线");
      if (!["native_mix", "external_dry_dialogue", "multi_stem"].includes(profile.audioOwnership)) {
        throw new Error("声音所有权模式无效。");
      }
      const voices = [...(content.project.characterVoices ?? [])];
      const idx = voices.findIndex((item) => item.entityId === profile.entityId);
      if (idx >= 0 && canonicalJson(voices[idx]) === canonicalJson(profile)) return { content, inverse: null };
      inverse = { type: "restoreProjectRecord", project: detached(content.project), timeline: detached(content.timeline) };
      if (idx >= 0) voices[idx] = detached(profile);
      else voices.push(detached(profile));
      content.project.characterVoices = voices;
      break;
    }
    case "restoreProjectRecord":
      inverse = { type: "restoreProjectRecord", project: detached(content.project), timeline: detached(content.timeline) };
      content.project = detached(mutation.project);
      content.timeline = detached(mutation.timeline);
      break;
    case "reorderProjectShots": {
      if (!Array.isArray(mutation.shotIds) || mutation.shotIds.length !== content.shots.length ||
          new Set(mutation.shotIds).size !== content.shots.length) {
        throw new Error("镜头调序列表必须完整覆盖全部既有镜头 ID。");
      }
      const byId = new Map(content.shots.map((shot) => [shot.id, shot]));
      const nextShots = mutation.shotIds.map((id) => {
        const shot = byId.get(id);
        if (!shot) throw new Error(`调序包含不存在的镜头：${id}`);
        const assignedScene = mutation.sceneAssignments?.[id] ?? shot.sceneId;
        if (!content.scenes.some((scene) => scene.id === assignedScene)) throw new Error("目标场次不存在。");
        return { ...shot, sceneId: assignedScene };
      });
      if (canonicalJson(nextShots) === canonicalJson(content.shots)) return { content, inverse: null };
      inverse = { type: "restoreShots", shots: detached(content.shots) };
      content.shots = nextShots;
      break;
    }
    case "restoreShots":
      inverse = { type: "restoreShots", shots: detached(content.shots) };
      content.shots = detached(mutation.shots);
      break;
    case "editScript":
    case "changeScriptRevision": {
      assertText(mutation.scriptText, "剧本", true);
      inverse = { type: "restoreFilm", bundle: filmBundle(content) };
      if (!changeScript(content, mutation.scriptText, mutation.type === "changeScriptRevision" ? mutation.revisionId : randomUUID())) {
        return { content, inverse: null };
      }
      break;
    }
    case "addFilmVariant":
    case "setFilmOutline":
    case "addDirectorProposal":
    case "adoptDirectorProposal":
    case "addAssetCandidate":
    case "adoptAssetCandidate":
    case "directorDecision":
    case "addDirectorRevisionCard":
      inverse = { type: "restoreFilm", bundle: filmBundle(content) };
      if (!applyFilmCommand(content, mutation)) return { content, inverse: null };
      break;
    case "selectEpisode":
    case "setEpisodeSubtitles":
    case "setEpisodeOverlay":
    case "setShotLock":
      inverse = { type: "restoreProduction", bundle: productionBundle(content) };
      if (!applyProductionCommand(content, mutation)) return { content, inverse: null };
      break;
    case "applyRoomCut":
      inverse = {type:"restoreProduction", bundle:productionBundle(content)};
      applyRoomCut(content,mutation);
      break;
    case "recordWriterResult":
      inverse = {type:"restoreFilm",bundle:filmBundle(content)};
      applyWriterResult(content,mutation.entry);
      break;
    case "repairWriterQuotes":
      inverse = {type:"restoreFilm",bundle:filmBundle(content)};
      repairWriterQuotes(content,mutation);
      break;
    case "adoptWriterDraft":
      inverse = {type:"restoreWriterAdoption",bundle:filmBundle(content),stage:detached(content.stage)};
      adoptWriterDraft(content,mutation);
      break;
    case "restoreWriterAdoption":
      inverse = {type:"restoreWriterAdoption",bundle:filmBundle(content),stage:detached(content.stage)};
      restoreFilmBundle(content,mutation.bundle);
      content.stage=detached(mutation.stage);
      break;
    case "adoptShotTake": {
      const createdNewTake = mutation.createTake !== undefined &&
        !content.production.takes.some((take) => take.id === mutation.createTake!.id);
      const beforeBundle = productionBundle(content);
      if (!applyProductionCommand(content, mutation)) return { content, inverse: null };
      inverse = {
        type: "restoreProduction",
        bundle: beforeBundle,
        ...(createdNewTake ? { removeManualTakeId: mutation.createTake!.id } : {}),
      };
      break;
    }
    case "registerShotGroup":
      inverse = { type: "removeShotGroup", groupId: mutation.groupId };
      if (!registerShotGroup(content, mutation)) return { content, inverse: null };
      break;
    case "removeShotGroup":
      inverse = removeShotGroup(content, mutation.groupId);
      break;
    case "addShotTake":
      inverse = { type: "removeManualTake", id: mutation.take.id };
      if (!applyProductionCommand(content, mutation)) return { content, inverse: null };
      break;
    case "removeManualTake":
      inverse = { type: "addShotTake", take: removeManualTake(content, mutation.id) };
      break;
    case "restoreProduction": {
      const beforeBundle = productionBundle(content);
      if (mutation.addManualTake) {
        applyProductionCommand(content, { type: "addShotTake", take: mutation.addManualTake });
      }
      restoreProduction(content, mutation.bundle);
      const removedTake = mutation.removeManualTakeId ? removeManualTake(content, mutation.removeManualTakeId) : undefined;
      inverse = {
        type: "restoreProduction",
        bundle: beforeBundle,
        ...(removedTake ? { addManualTake: removedTake } : {}),
        ...(mutation.addManualTake ? { removeManualTakeId: mutation.addManualTake.id } : {}),
      };
      break;
    }
    case "editStudio":
    case "setSceneStage":
    case "setStageBinding":
      inverse = { type: "restoreStage", stage: detached(content.stage) };
      if (!applyStageCommand(content, mutation)) return { content, inverse: null };
      break;
    case "restoreStage":
      inverse = { type: "restoreStage", stage: detached(content.stage) };
      content.stage = detached(mutation.stage);
      break;
    case "restoreFilm":
      inverse = { type: "restoreFilm", bundle: filmBundle(content) };
      restoreFilmBundle(content, mutation.bundle);
      break;
    case "addEpisode":
      append(content.episodes, mutation.episode, "分集");
      inverse = { type: "removeEpisode", id: mutation.episode.id };
      break;
    case "addScene":
      append(content.scenes, mutation.scene, "场次");
      inverse = { type: "removeScene", id: mutation.scene.id };
      break;
    case "removeEmptyScene": {
      const issue=emptySceneRemovalIssue(content,mutation.sceneId);
      if(issue)throw Error(issue);
      const index=content.scenes.findIndex(s=>s.id===mutation.sceneId);
      inverse={type:"restoreEmptyScene",scene:remove(content.scenes,mutation.sceneId),index};
      break;
    }
    case "restoreEmptyScene": {
      if(!Number.isSafeInteger(mutation.index)||mutation.index<0||mutation.index>content.scenes.length)throw Error("场次恢复顺序无效。");
      append(content.scenes,mutation.scene,"场次");
      content.scenes.splice(mutation.index,0,content.scenes.pop()!);
      inverse={type:"removeEmptyScene",sceneId:mutation.scene.id};
      break;
    }
    case "addShot":
      append(content.shots, mutation.shot, "镜头");
      inverse = { type: "removeShot", id: mutation.shot.id };
      break;
    case "addImportedAssetCandidate": {
      if (mutation.asset.kind !== "image" || mutation.candidate.assetId !== mutation.asset.id) {
        throw new Error("图片候选与导入素材身份不一致。");
      }
      // One atomic history edit. Undo retains registered returned image bytes.
      const imported = applyMutation(content, { type: "addAsset", asset: mutation.asset });
      const candidate = applyMutation(imported.content, { type: "addAssetCandidate", candidate: mutation.candidate });
      if (!candidate.inverse && imported.inverse) throw new Error("现有候选没有完整素材登记。");
      return {content: candidate.content, inverse: candidate.inverse};
    }
    case "addAsset":
      if (!registerAsset(content, mutation.asset)) return { content, inverse: null };
      inverse = { type: "removeAsset", id: mutation.asset.id };
      break;
    case "addAssets": {
      if (!Array.isArray(mutation.assets) || !mutation.assets.length) throw new Error("批量素材列表为空或无效。");
      const ids: string[] = [];
      for (const asset of mutation.assets) if (registerAsset(content, asset)) ids.push(asset.id);
      if (!ids.length) return { content, inverse: null };
      inverse = { type: "removeAssets", ids };
      break;
    }
    case "replaceTimeline":
      if (canonicalJson(content.timeline) === canonicalJson(mutation.timeline)) {
        return { content, inverse: null };
      }
      inverse = { type: "replaceTimeline", timeline: content.timeline };
      content.timeline = detached(mutation.timeline);
      break;
    case "removeEpisode":
      inverse = { type: "addEpisode", episode: remove<ProjectEpisode>(content.episodes, mutation.id) };
      break;
    case "removeScene":
      inverse = { type: "addScene", scene: remove<ProjectScene>(content.scenes, mutation.id) };
      break;
    case "removeShot":
      inverse = { type: "addShot", shot: remove<ProjectShot>(content.shots, mutation.id) };
      break;
    case "removeAsset":
      inverse = { type: "addAsset", asset: undoAssetRegistration(content, mutation.id) };
      break;
    case "removeAssets":
      inverse = { type: "addAssets", assets: mutation.ids.map((id) => undoAssetRegistration(content, id)) };
      break;
    default:
      throw new Error("未知工程命令。");
  }
  return { content, inverse };
}
