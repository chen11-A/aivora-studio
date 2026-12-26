import { createHash } from "node:crypto";
import type { CreativeChange, CreativeDecision, CreativeScope, CreativeTopic } from "../../shared/types/creative-decision";
import type { RouteBinding } from "../../shared/types/provider";
import { resolveShotEffectiveZone } from "../../shared/continuity-validator";
import { resolveShotSceneAsset } from "../../shared/prompt-compiler";
import { resolveActiveVisualTake } from "../../shared/media-selection";
import { computeEpisodeExportSnapshotDigest } from "../../shared/studio-truth";
import type { GlobalConfigStore } from "./global-store";
import type { ProjectStore } from "./project-store";
import type { SqliteDriver } from "./sqlite-driver";
import { readWorkspaceFromDb } from "./project-reader";
import { loadLatestVisualSpecs } from "./visual-spec-store";
import { rowToAsset } from "./media-import";
import { decisionMedia } from "./creative-decision-media";

type Stores = { projects: ProjectStore; globalConfig: GlobalConfigStore };
type RecordRow = { accepted: number; revision: number; basis: string; summary: string; saved_at: string };

function scopeId(scope: CreativeScope): string {
  return "actorId" in scope ? scope.actorId : scope.episodeId;
}

function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function current(db: SqliteDriver, dir: string, config: GlobalConfigStore, scope: CreativeScope) {
  const { projectId } = scope;
  const media = decisionMedia(dir);
  function item(topic: CreativeTopic, summary: string, body: unknown, blocked?: string): CreativeDecision {
    const basis = digest([projectId, topic, scopeId(scope), body]);
    const row = db.get<RecordRow>(
      "SELECT * FROM creative_decisions WHERE project_id=? AND topic=? AND scope_id=? ORDER BY revision DESC LIMIT 1",
      projectId, topic, scopeId(scope));
    return {
      topic, summary, basis, blocked, revision: row?.revision ?? 0,
      status: !row ? "pending" : !row.accepted ? "withdrawn" : row.basis !== basis || blocked ? "changed" : "accepted",
      ...(row ? { previous: { basis: row.basis, summary: row.summary, savedAt: row.saved_at } } : {}),
    };
  }
  if ("actorId" in scope) {
    const row = db.get<Record<string, unknown>>(
      "SELECT * FROM assets WHERE project_id=? AND id=? AND kind='character'", projectId, scope.actorId);
    if (!row) throw new Error("当前作品没有该角色。");
    const actor = rowToAsset(row);
    const reference = media.voice(actor);
    const profileInvalid = row.voice_profile_json != null && !actor.voiceProfile;
    const issue = profileInvalid ? "已保存的音色档案无法解析。" :
      reference.invalid ? "请重新导入作品内可读的参考音频。" :
      !actor.voiceId?.trim() ? "请先选择并保存默认声线。" : undefined;
    const voice = item("voice", `${actor.name} · ${actor.voiceId || "未设置"}` +
      (actor.voiceProfile ? " · 含已保存的音色档案" : "") +
      (reference.sha ? ` · 参考音频 ${reference.sha.slice(0, 12)}` : ""), reference.body, issue);
    if (voice.status === "changed") {
      voice.blocked = (issue ?? "声线或参考依据已变化。") + "请先解除旧锁，核对后再锁定。";
    }
    return [voice];
  }

  const ws = readWorkspaceFromDb(db, projectId, dir);
  const ep = ws.episodes.find(e => e.id === scope.episodeId && e.projectId === projectId);
  if (!ep) throw new Error("分集已变化，请重新打开。");
  const shots = ws.shots.filter(s => s.episodeId === ep.id);
  const scenes = ws.scenes.filter(s => s.episodeId === ep.id);
  const saved = db.get<{ sample_shot_id: string | null }>(
    "SELECT sample_shot_id FROM creative_decisions WHERE project_id=? AND topic='sample' AND scope_id=? ORDER BY revision DESC LIMIT 1",
    projectId, ep.id);
  const shot = shots.find(s => s.id === (scope.shotId ?? saved?.sample_shot_id));
  if (scope.shotId !== undefined && !shot) throw new Error("样片不在当前分集。");
  const specs = loadLatestVisualSpecs(db, projectId).filter(v =>
    v.scope === "project" || (v.scope === "scene" ? scenes : shots).some(s => s.id === v.scopeId));
  // Preserve per-shot assignments, not just the episode's set of asset IDs.
  // Scene and order also select implicit variants, even without an explicit map.
  const assignments = shots.map(s => ({
    id: s.id, scene: s.sceneId, order: s.orderIndex,
    characters: s.characterAssetIds, props: s.propAssetIds ?? [], required: s.requiredRefAssetIds ?? [],
    variants: Object.entries(s.assetVariantMap ?? {}).sort(([a], [b]) => a.localeCompare(b)),
    zones: (["in", "out"] as const).map(edge => ({
      zone: resolveShotEffectiveZone(ws, s, edge),
      assetId: resolveShotSceneAsset(ws, s, edge)?.id,
    })),
    speaker: s.speakerAssetId,
    turns: (s.dialogueTurns ?? []).map(t => [t.id, t.speakerAssetId, t.isOffScreen]),
    first: s.selectedImageTakeId, last: s.endFrameMediaPath, motion: s.referenceVideoPath,
  }));
  const refs = new Set([
    ...specs.flatMap(v => v.content.referenceAssetIds),
    ...scenes.flatMap(s => [s.locationAssetId, ...(s.sceneReferenceAssetIds ?? [])]),
    ...assignments.flatMap(a => a.zones.flatMap(z => [z.zone.sceneAssetId, z.assetId])),
    ...shots.flatMap(s => [
      ...s.characterAssetIds, ...(s.propAssetIds ?? []), ...(s.requiredRefAssetIds ?? []),
      s.speakerAssetId, ...(s.dialogueTurns ?? []).map(t => t.speakerAssetId),
    ]),
  ]);
  const assets = ws.assets.filter(a => refs.has(a.id)).sort((a, b) => a.id.localeCompare(b.id));
  const style = digest([ws.project.stylePreset, ws.project.aspectRatio,
    specs.map(v => [v.scope, v.scopeId, v.revision, v.contentSha256, v.frozen]),
    scenes.map(s => [s.id, s.locationAssetId, s.sceneReferenceAssetIds, s.locationZoneId, s.locationZoneLabel]),
    assignments,
    assets.map(a => [a.id, a.kind, a.name, a.description, a.lightingNotes, a.lockedRef, a.mediaPath, a.mediaSha256, a.variants])]);
  const script = digest([ep.scriptText, ep.contentMode, ep.adaptationSourceText]);
  const cut = computeEpisodeExportSnapshotDigest(ws, ep.id);
  const voices = assets.filter(a => a.kind === "character").map(a => [a.id, ...media.voice(a).body]);
  const production = digest([script, style, cut, voices]);
  const visual = shot && resolveActiveVisualTake(shot, ws.takes);
  const sample = media.sample(visual);
  const policy = db.get<{ max_budget_cents: number; hard_freeze: number; currency: string }>(
    "SELECT max_budget_cents,hard_freeze,currency FROM budget_policies WHERE project_id=?", projectId);
  const cap = policy?.max_budget_cents ?? 0;
  const identity = (route: RouteBinding | undefined | null) => route ?
    [route.source, route.sourceId, route.modelId, config.identity.peekGeneration(route.source, route.sourceId)] : null;
  const routes = Object.entries(config.getSnapshot().routing).map(([key, route]) => [key, identity(route)]);
  const overrides = shots.map(({ id, modelOverride: route }) =>
    [id, route?.draftQuality, identity(route?.image), identity(route?.video), identity(route?.tts)]);
  const budget = policy?.hard_freeze ? "已暂停付费" : cap > 0 ? `${policy?.currency} ${(cap / 100).toFixed(2)}` : "未设上限";
  const signed = ws.signedOffEpisodeDigests?.[ep.id] === cut;
  return [
    item("script", `${ep.title} · ${ep.scriptText.length} 字`, script,
      !ep.scriptText.trim() || ep.contentMode === "idea" ? "请先保存剧本。" : undefined),
    item("style", `${ws.project.stylePreset} · ${ws.project.aspectRatio} · ${specs.length} 项视觉规范`, style),
    { ...item("sample", shot && visual ? `${shot.title} · 已采用 V${visual.versionNumber}` : "本集代表镜",
      [production, shot?.id, visual?.id, visual?.mediaPath, visual?.mediaSha256, sample.sha],
      sample.blocked),
      sampleShotId: shot?.id },
    item("budget", `作品上限 · ${budget} · 仅记录本集意向`, [production, policy, routes, overrides]),
    item("final", `${shots.length} 镜 · ${signed ? "本版已有审片签核" : "待审片签核"}`,
      [production, signed], signed && shots.length ? undefined : "请先在交付流程签核当前版本。"),
  ];
}

export function readCreativeDecisions(deps: Stores, scope: CreativeScope) {
  return deps.projects.withProjectDb(scope.projectId, (db, dir) => current(db, dir, deps.globalConfig, scope));
}

export function saveCreativeDecision(deps: Stores, change: CreativeChange) {
  const { scope, topic, accept } = change;
  return deps.projects.withProjectDb(scope.projectId, (db, dir) => db.transaction(() => {
    const items = current(db, dir, deps.globalConfig, scope);
    const target = items.find(item => item.topic === topic);
    if (!target || typeof accept !== "boolean" || target.revision !== change.expectedRevision ||
        target.basis !== change.expectedBasis) throw new Error("依据或确认记录已变化，请刷新后再决定。");
    if (accept && target.blocked) throw new Error(target.blocked);
    if (accept ? target.status === "accepted" : !["accepted", "changed"].includes(target.status))
      throw new Error("确认状态已变化，请刷新。");
    const savedAt = new Date().toISOString();
    db.run(`INSERT INTO creative_decisions(project_id,topic,scope_id,revision,basis,summary,saved_at,accepted,sample_shot_id)
      VALUES(?,?,?,?,?,?,?,?,?)`, scope.projectId, topic, scopeId(scope), target.revision + 1, target.basis,
      target.summary, savedAt, accept ? 1 : 0, target.sampleShotId ?? null);
    db.run("UPDATE projects SET updated_at=? WHERE id=?", savedAt, scope.projectId);
    if (topic === "voice" && !accept && target.status === "changed")
      return current(db, dir, deps.globalConfig, scope);
    return items.map(item => item !== target ? item : {
      ...target, revision: target.revision + 1, status: accept ? "accepted" as const : "withdrawn" as const,
      previous: { summary: target.summary, basis: target.basis, savedAt },
    });
  }));
}
