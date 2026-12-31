import { canonicalJson, detached } from "../core/json";
import type { ProjectContent } from "../core/types";
import { currentAssetCandidates, currentDirectorProposal, plannedReferenceIds, type DirectorShot } from "../film";
import { selectShotReferenceCandidates } from "../film/shot-references";
import type { TimelineDocument } from "../timeline";

export type Input = ProjectContent<TimelineDocument>;
export const artLabels = {
  tone: "色调与材质",
  light: "场景光源与灯位",
  set: "陈设与地标",
  costume: "妆发与衣袖",
  prop: "道具与纸面",
  finish: "后期处理备注（仅本机）",
};
export type ArtKey = keyof typeof artLabels;
export const artKeys = Object.keys(artLabels) as ArtKey[];
export type ArtFields = Partial<Record<ArtKey, string>>;
export type ArtScope = "project" | "scene" | "shot";
export interface ArtLayer {
  scope: ArtScope;
  key: string;
  fields: ArtFields;
  // Local priorities override only the named entity. null explicitly selects its master.
  variants: { entityId: string; variantId: string | null }[];
}
interface ArtSample {
  fields: ArtFields;
  width: number;
  height: number;
  entities: { entityId: string; variantId: string | null }[];
  references: { id: string; entityId: string; variantId: string | null; assetId: string; role: string; sha256: string }[];
}
export interface ArtLock { key: string; value: ArtSample }
export interface ArtState { layers: ArtLayer[]; frozen: ArtLock[] }
export type ArtChange =
  | { kind: "art"; scope: ArtScope; ids: string[]; fields: ArtFields;
      variant?: { entityId: string; variantId: string | null | "inherit" } }
  | { kind: "freeze"; shotIds: string[]; frozen: boolean };

export function artKey(input: Input, scope: ArtScope, id: string) {
  const { film, project } = input;
  return canonicalJson(scope === "project" ? [project.id] : [project.id, film.scriptRevision, film.outline?.id ?? null, scope, id]);
}
export const isLocked = (input: Input, id: string) =>
  input.production.takeSelections.some(s => s.shotId === id && s.locked);
export function layerOf(input: Input, scope: ArtScope, id: string, art = input.stage?.studio) {
  return art?.layers.find(l => l.scope === scope && l.key === artKey(input, scope, id));
}
export function artForShot(input: Input, shot: DirectorShot, art: ArtState | undefined = input.stage?.studio) {
  const preset = input.project.intent?.visualStyle?.trim();
  const fields: ArtFields = preset ? { tone: preset } : {};
  const bindings = new Map<string, string | null>();
  for (const [scope, id] of [["project", input.project.id], ["scene", shot.sceneId], ["shot", shot.id]] as const) {
    const layer = art?.layers.find(l => l.scope === scope && l.key === artKey(input, scope, id));
    if (scope === "shot") {
      for (const [entityId, version] of Object.entries(shot.variantOverrides ?? {})) bindings.set(entityId, version);
    }
    if (!layer) continue;
    Object.assign(fields, layer.fields);
    for (const binding of layer.variants) bindings.set(binding.entityId, binding.variantId);
  }
  const issues: string[] = [];
  const proposal = currentDirectorProposal(input.film);
  const planned = proposal && plannedReferenceIds(proposal, shot.id);
  const active = currentAssetCandidates(input.film);
  const pinned = art?.frozen.find(lock => lock.key === artKey(input, "shot", shot.id));
  const chosen = planned
    ? planned.flatMap(id => active.filter(c => c.id === id))
    : selectShotReferenceCandidates(input.film, {
      referenceEntityIds: shot.referenceEntityIds,
      variantOverrides: Object.fromEntries([...bindings].filter((pair): pair is [string, string] => pair[1] !== null)),
    });
  if (planned && planned.length !== chosen.length) issues.push("导演确认的参考已变化，请重新确认。");
  const live: ArtSample = {
    fields, width: input.timeline.width, height: input.timeline.height,
    entities: shot.referenceEntityIds.map(entityId => ({
      entityId, variantId: bindings.has(entityId) ? bindings.get(entityId)! :
        chosen.find(c => c.entityId === entityId)?.variantId ?? null,
    })),
    references: chosen.map(c => ({
      id: c.id, assetId: c.assetId, role: c.role, entityId: c.entityId, variantId: c.variantId ?? null,
      sha256: input.assets.find(a => a.id === c.assetId && a.kind === "image")?.sha256 ?? "",
    })),
  };
  const value = pinned?.value ?? live;
  if (value.width !== input.timeline.width || value.height !== input.timeline.height)
    issues.push("冻结时画幅与当前时间线不同，请复核构图。");
  if (pinned && (canonicalJson(shot.referenceEntityIds) !== canonicalJson(value.entities.map(e => e.entityId)) ||
    (planned && canonicalJson(planned) !== canonicalJson(value.references.map(c => c.id)))))
    issues.push("冻结镜的身份清单或计划已变化，请明确解冻后复核。");
  const references = value.references.flatMap(ref => {
    const candidate = active.find(c => c.id === ref.id && c.assetId === ref.assetId && c.role === ref.role &&
      c.entityId === ref.entityId && (c.variantId ?? null) === ref.variantId);
    if (!candidate || !ref.sha256 || !input.assets.some(a => a.id === ref.assetId && a.kind === "image" && a.sha256 === ref.sha256)) {
      issues.push("已指定的图片被替换或已退出采用清单，不能改用同名图片。");
      return [];
    }
    return [candidate];
  });
  for (const { entityId, variantId } of value.entities) {
    const name = input.film.outline?.entities.find(e => e.id === entityId)?.name ?? entityId;
    const images = references.filter(c => c.entityId === entityId);
    if (shot.variantOverrides?.[entityId] && shot.variantOverrides[entityId] !== variantId)
      issues.push(name + "的导演变体与当前美术选择不同，请先复核变体。");
    if (variantId && !images.some(c => c.variantId === variantId))
      issues.push(name + "缺少已指定变体的采用图，请先补图并复核导演计划。");
    if (images.some(c => (c.variantId ?? null) !== variantId))
      issues.push(name + "的计划参考与生效版本冲突，不能混用母图或其他变体。");
  }
  const visualStyle = artKeys.filter(k => k !== "finish" && value.fields[k]).map(k =>
    k === "tone" ? value.fields[k] : artLabels[k] + " " + value.fields[k]).join("。");
  return { value, live, frozen: !!pinned, references, visualStyle, issues, basis: canonicalJson(value) };
}

export function validateArt(art: ArtState) {
  if (!Array.isArray(art.layers) || !Array.isArray(art.frozen)) throw Error("美术记录无效");
  const seen = new Set<string>();
  for (const layer of art.layers) {
    if (!["project", "scene", "shot"].includes(layer.scope) || !layer.key || seen.has(layer.key) ||
        !Array.isArray(layer.variants) || !layer.fields || Array.isArray(layer.fields)) throw Error("美术层重复或不完整");
    seen.add(layer.key);
    for (const [key, v] of Object.entries(layer.fields)) {
      if (!artKeys.includes(key as ArtKey) || typeof v !== "string" || !v.trim() || v.length > 240)
        throw Error("美术单项限 240 字");
    }
    if (new Set(layer.variants.map(v => v.entityId)).size !== layer.variants.length ||
        layer.variants.some(v => !v.entityId || (v.variantId !== null && !v.variantId))) throw Error("美术版本无效");
  }
  seen.clear();
  for (const lock of art.frozen) {
    if (typeof lock.key !== "string" || !lock.key || seen.has(lock.key) || !lock.value?.fields ||
      !Array.isArray(lock.value.entities) || !Array.isArray(lock.value.references) ||
      !Number.isSafeInteger(lock.value.width) || !Number.isSafeInteger(lock.value.height)) throw Error("美术冻结依据无效");
    seen.add(lock.key);
  }
}

/** Derive the actual changes in the repository as well as in the preview.
 * Frozen identities are never rewritten by a wider scope edit. */
export function previewArt(input: Input, change: ArtChange) {
  const proposal = currentDirectorProposal(input.film);
  if (!proposal) throw Error("请先采用导演计划");
  const shots = proposal.shots;
  const active = shots.filter(s => input.scenes.some(scene =>
    scene.id === s.sceneId && scene.episodeId === input.production.activeEpisodeId));
  const prior = input.stage.studio;
  const art: ArtState = detached({ layers: prior?.layers ?? [], frozen: prior?.frozen ?? [] });
  const freeze = (shot: DirectorShot, explicit: boolean) => {
    const key = artKey(input, "shot", shot.id);
    const before = artForShot(input, shot, prior);
    if (explicit && before.issues.length) throw Error(before.issues.join(" "));
    if (!before.frozen) art.frozen.push({ key, value: before.value });
  };
  const ids = change.kind === "freeze" ? change.shotIds : change.ids;
  if (!Array.isArray(ids) || !ids.length || new Set(ids).size !== ids.length) throw Error("请选择作用范围");
  for (const id of ids) {
    const shot = active.find(s => s.id === id);
    if (change.kind === "freeze") {
      if (!shot || isLocked(input, id) && !change.frozen) throw Error("请先选中当前集并解除镜头锁");
      if (change.frozen) freeze(shot, true);
      else art.frozen = art.frozen.filter(item => item.key !== artKey(input, "shot", id));
      continue;
    }
    const { scope, fields, variant } = change;
    if (scope === "project" ? id !== input.project.id : scope === "scene" ?
      !active.some(s => s.sceneId === id) : !shot || isLocked(input, id) || artForShot(input, shot).frozen)
      throw Error("作用范围失效或所选镜头已冻结");
    const key = artKey(input, scope, id);
    const layer: ArtLayer = art.layers.find(l => l.key === key) ?? { scope, key, fields: {}, variants: [] };
    const next = { ...layer.fields } as ArtFields;
    for (const [k, text] of Object.entries(fields)) {
      if (!artKeys.includes(k as ArtKey) || typeof text !== "string") throw Error("美术字段无效");
      if (text.trim()) next[k as ArtKey] = text.trim();
      else delete next[k as ArtKey];
    }
    let variants = layer.variants;
    if (variant) {
      const {entityId, variantId} = variant;
      if (!input.film.outline?.entities.some(e => e.id === entityId) ||
          (scope === "shot" && !shot!.referenceEntityIds.includes(entityId)) ||
          (variantId !== null && variantId !== "inherit" && !input.film.variants.some(v =>
            v.id === variantId && v.entityId === entityId && v.outlineId === input.film.outline?.id && v.scriptRevision === input.film.scriptRevision)))
        throw Error("所选版本不属于当前镜头或母资产");
      variants = variants.filter(v => v.entityId !== entityId);
      if (variantId !== "inherit") variants.push({ entityId, variantId });
    }
    art.layers = art.layers.filter(l => l.key !== key);
    if (Object.keys(next).length || variants.length) art.layers.push({ scope, key, fields: next, variants });
  }
  if (change.kind === "art") {
    for (const shot of shots) {
      if (isLocked(input, shot.id) && artForShot(input, shot, art).basis !== artForShot(input, shot).basis)
        freeze(shot, false);
    }
  }
  validateArt(art);
  const diff = shots.flatMap(shot => {
    const before = artForShot(input, shot);
    const after = artForShot(input, shot, art);
    return before.basis === after.basis && before.frozen === after.frozen ? [] : [{ shot, before, after }];
  });
  return { art, diff };
}
