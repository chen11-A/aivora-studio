import { z } from "zod";
import { sampleRisksForShot } from "../../shared/creative-risks";
import type { ProjectWorkspace } from "../../shared/types/domain";
import type { CreativeDependency, SampleCoverage } from "../../shared/types/creative-decision";
import { digest, shotDependencies } from "./creative-shot-dependencies";
import { inspectSample, sampleRange } from "./creative-sample";
import type { CreativeChange, CreativeDecision, CreativeScope, CreativeTopic } from "../../shared/types/creative-decision";
import type { RouteBinding } from "../../shared/types/provider";
import { computeEpisodeExportSnapshotDigest } from "../../shared/studio-truth";
import type { GlobalConfigStore } from "./global-store";
import type { ProjectStore } from "./project-store";
import type { SqliteDriver } from "./sqlite-driver";
import { readWorkspaceFromDb } from "./project-reader";
import { loadLatestVisualSpecs } from "./visual-spec-store";
import { rowToAsset } from "./media-import";
import { decisionMedia } from "./creative-decision-media";

type Stores = { projects: ProjectStore; globalConfig: GlobalConfigStore };
type RecordRow = { detail_json: string | null; accepted: number; revision: number; basis: string; summary: string; saved_at: string };

function scopeId(scope: CreativeScope): string {
  return "actorId" in scope ? scope.actorId : scope.episodeId;
}

const detailSchema = z.object({
  note: z.string().max(400).optional(),
  response: z.enum(["returned", "paused"]).optional(),
  sampleShotIds: z.array(z.string().min(1)).optional(),
  dependencies: z.array(z.object({ shotId: z.string(), basis: z.string() })).optional(),
});
function parseDetail(raw: string | null | undefined): z.infer<typeof detailSchema> {
  if (!raw) return {};
  try { return detailSchema.parse(JSON.parse(raw)); }
  catch { throw new Error("创作记录无法解析，请先核对作品备份。"); }
}

type SampleRow = RecordRow & { sample_shot_id: string | null };
function sampleHistory(db: SqliteDriver, projectId: string, episodeId: string) {
  const rows = db.all<SampleRow>(
    "SELECT * FROM creative_decisions WHERE project_id=? AND topic='sample' AND scope_id=? ORDER BY revision DESC",
    projectId, episodeId);
  const seen = new Set<string>();
  return rows.map(row => {
    const detail = parseDetail(row.detail_json);
    const ids = detail.sampleShotIds ?? (row.sample_shot_id ? [row.sample_shot_id] : []);
    return { row, detail, ids };
  }).filter(({ ids }) => {
    const key = JSON.stringify(ids);
    if (!ids.length || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
function coverageFor(ws: ProjectWorkspace, episodeId: string, history: ReturnType<typeof sampleHistory>,
  media: ReturnType<typeof decisionMedia>, dependencies: CreativeDependency[]): SampleCoverage[] {
  const projectId = ws.project.id;
  const ep = ws.episodes.find(e => e.id === episodeId && e.projectId === projectId);
  if (!ep) throw new Error("请核对样片所属分集。");
  const shots = ws.shots.filter(s => s.episodeId === episodeId).sort((a, b) => a.orderIndex - b.orderIndex);
  const script = digest([ep.scriptText, ep.contentMode, ep.adaptationSourceText]);
  return history.map(({ row, ids, detail }) => {
    const range = sampleRange({ projectId, episodeId }, shots, ids);
    const sample = inspectSample(ws, episodeId, range, media, dependencies);
    const basis = digest([projectId, "sample", episodeId, [script, sample.body]]);
    const risks = [...new Set(range.flatMap((s, i) => sampleRisksForShot(s, range[i - 1])))];
    return { shotIds: ids, revision: row.revision, summary: row.summary, note: detail.note, basis, risks,
      status: !row.accepted ? (detail.response ?? "withdrawn") :
        row.basis !== basis || sample.blocked ? "changed" : "accepted" };
  });
}

// Read-only. Never infer permission from a different clip or from a renderer's previous result.
export function readSampleCoverage(db: SqliteDriver, ws: ProjectWorkspace, episodeId: string,
  shotIds?: readonly string[]): SampleCoverage[] {
  const history = sampleHistory(db, ws.project.id, episodeId)
    .filter(({ ids }) => !shotIds || ids.some(id => shotIds.includes(id)));
  if (!history.length) return [];
  const included = new Set(history.flatMap(s => s.ids));
  const shots = ws.shots.filter(s => s.episodeId === episodeId && included.has(s.id));
  const media = decisionMedia(ws.dirPath);
  const dependencies = shotDependencies(ws, shots, loadLatestVisualSpecs(db, ws.project.id), media);
  return coverageFor(ws, episodeId, history, media, dependencies);
}

function current(db: SqliteDriver, dir: string, config: GlobalConfigStore, scope: CreativeScope): CreativeDecision[] {
  const { projectId } = scope;
  const media = decisionMedia(dir);
  function item(topic: CreativeTopic, summary: string, body: unknown, blocked?: string): CreativeDecision {
    const basis = digest([projectId, topic, scopeId(scope), body]);
    const row = db.get<RecordRow>(
      "SELECT * FROM creative_decisions WHERE project_id=? AND topic=? AND scope_id=? ORDER BY revision DESC LIMIT 1",
      projectId, topic, scopeId(scope));
    const prior = parseDetail(row?.detail_json);
    const responses = topic === "voice" ? undefined : db.all<RecordRow>(
      "SELECT * FROM creative_decisions WHERE project_id=? AND topic=? AND scope_id=? AND accepted=0 AND detail_json IS NOT NULL ORDER BY revision DESC",
      projectId, topic, scopeId(scope)).flatMap(old => {
        const { response, note } = parseDetail(old.detail_json);
        return response ? [{ revision: old.revision, summary: old.summary, savedAt: old.saved_at, response, note }] : [];
      });
    return {
      topic, summary, basis, blocked, responses, revision: row?.revision ?? 0,
      status: !row ? "pending" : !row.accepted ? (prior.response ?? "withdrawn") : row.basis !== basis || blocked ? "changed" : "accepted",
      ...(row ? { previous: { basis: row.basis, summary: row.summary, savedAt: row.saved_at, note: prior.note, response: prior.response } } : {}),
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
  const shots = ws.shots.filter(s => s.episodeId === ep.id).sort((a, b) => a.orderIndex - b.orderIndex);
  const scenes = ws.scenes.filter(s => s.episodeId === ep.id);
  const history = sampleHistory(db, projectId, ep.id);
  const recorded = history[0]?.ids ?? [];
  const range = sampleRange(scope, shots, recorded);
  const specs = loadLatestVisualSpecs(db, projectId).filter(v =>
    v.scope === "project" || (v.scope === "scene" ? scenes : shots).some(s => s.id === v.scopeId));
  const dependencies = shotDependencies(ws, shots, specs, media);
  const savedStyle = db.get<{ detail_json: string | null }>(
    "SELECT detail_json FROM creative_decisions WHERE project_id=? AND topic='style' AND scope_id=? ORDER BY revision DESC LIMIT 1",
    projectId, ep.id);
  const old = parseDetail(savedStyle?.detail_json).dependencies;
  const prior = new Map(old?.map(d => [d.shotId, d.basis]));
  const style = digest([ws.project.stylePreset, ws.project.aspectRatio,
    dependencies.map(d => [d.shotId, d.basis]),
    !shots.length ? specs.map(v => [v.scopeId, v.contentSha256]) : null]);
  const script = digest([ep.scriptText, ep.contentMode, ep.adaptationSourceText]);
  const cut = computeEpisodeExportSnapshotDigest(ws, ep.id);
  const production = digest([script, style, cut, shots.map(s => [s.speechStyle, s.performanceSheet, s.spatialBlocking,
    s.continuityPlan, s.visualPrompt, s.negativePrompt, s.videoGenMode, s.locked])]);
  const sample = inspectSample(ws, ep.id, range, media, dependencies);
  const sampleShotIds = range.map(s => s.id);
  const coverage = coverageFor(ws, ep.id, history, media, dependencies);
  const selected = history.find(e => JSON.stringify(e.ids) === JSON.stringify(sampleShotIds));
  const selectedStatus = coverage.find(c => c.revision === selected?.row.revision);
  // The episode revision remains the compare-and-swap token even when editing an older range.
  const sampleItem = item("sample", sample.summary, [script, sample.body], sample.blocked);
  if (sampleShotIds.length) {
    sampleItem.status = selectedStatus?.status ?? "pending";
    sampleItem.previous = selected ? { summary: selected.row.summary, basis: selected.row.basis,
      savedAt: selected.row.saved_at, note: selected.detail.note, response: selected.detail.response } : undefined;
  }
  const policy = db.get<{ max_budget_cents: number; hard_freeze: number; currency: string; credits_only?: number }>(
    "SELECT max_budget_cents,hard_freeze,currency,credits_only FROM budget_policies WHERE project_id=?", projectId);
  const cap = policy?.max_budget_cents ?? 0;
  const identity = (route: RouteBinding | undefined | null) => route ?
    [route.source, route.sourceId, route.modelId, config.identity.peekGeneration(route.source, route.sourceId)] : null;
  const routes = Object.entries(config.getSnapshot().routing).map(([key, route]) => [key, identity(route)]);
  const overrides = shots.map(({ id, modelOverride: route }) =>
    [id, route?.draftQuality, identity(route?.image), identity(route?.video), identity(route?.tts)]);
  const budget = policy?.credits_only ? "仅赠金，无法证实隔离实付" : policy?.hard_freeze ? "已暂停付费" : cap > 0 ? `${policy?.currency} ${(cap / 100).toFixed(2)}` : "未设上限";
  const signed = ws.signedOffEpisodeDigests?.[ep.id] === cut;
  return [
    item("script", `${ep.title} · ${ep.scriptText.length} 字`, script,
      !ep.scriptText.trim() || ep.contentMode === "idea" ? "请先保存剧本。" : undefined),
    { ...item("style", `${ws.project.stylePreset} · ${ws.project.aspectRatio} · ${specs.length} 项视觉规范`, style),
      dependencies: dependencies.map(d => ({ ...d, changed: !!old && prior.get(d.shotId) !== d.basis })),
      removedShotIds: old?.filter(d => !dependencies.some(c => c.shotId === d.shotId)).map(d => d.shotId) },
    { ...sampleItem, sampleShotId: range[0]?.id, sampleShotIds, coverage },
    item("budget", `作品上限 · ${budget} · 仅记录本集意向`, [production, policy && !policy.credits_only ? { max_budget_cents: policy.max_budget_cents, hard_freeze: policy.hard_freeze, currency: policy.currency } : policy, routes, overrides]),
    item("final", `${shots.length} 镜 · ${signed ? "本版已有审片签核" : "待审片签核"}`,
      [production, signed], signed && shots.length ? undefined : "请先在交付流程签核当前版本。"),
  ];
}

export function readCreativeDecisions(deps: Stores, scope: CreativeScope) {
  return deps.projects.withProjectDb(scope.projectId, (db, dir) => current(db, dir, deps.globalConfig, scope));
}

export function saveCreativeDecision(deps: Stores, change: CreativeChange) {
  const { scope, topic, accept, response, note } = change;
  if (response !== undefined && (accept !== false || topic === "voice" ||
      (response !== "returned" && response !== "paused")))
    throw new Error("当前决定不能退回或暂停。");
  if (note !== undefined && (typeof note !== "string" || note.length > 400))
    throw new Error("意见最多 400 字。");
  if (response === "returned" && !note?.trim()) throw new Error("请填写需要修改之处。");
  return deps.projects.withProjectDb(scope.projectId, (db, dir) => db.transaction(() => {
    const items = current(db, dir, deps.globalConfig, scope);
    const target = items.find(item => item.topic === topic);
    if (!target || typeof accept !== "boolean" || target.revision !== change.expectedRevision ||
        target.basis !== change.expectedBasis) throw new Error("依据或确认记录已变化，请刷新后再决定。");
    if (accept && target.blocked) throw new Error(target.blocked);
    if (topic === "sample" && !target.sampleShotIds?.length)
      throw new Error("请先指定本集连续样片范围。");
    if (!response && (accept ? target.status === "accepted" : !["accepted", "changed", "paused", "returned"].includes(target.status)))
      throw new Error("确认状态已变化，请刷新。");
    const savedAt = new Date().toISOString();
    const detail = JSON.stringify({ response, note: response ? note?.trim() : undefined,
      sampleShotIds: target.sampleShotIds,
      dependencies: target.dependencies?.map(({ shotId, basis }) => ({ shotId, basis })) });
    db.run(`INSERT INTO creative_decisions(project_id,topic,scope_id,revision,basis,summary,saved_at,accepted,sample_shot_id,detail_json)
      VALUES(?,?,?,?,?,?,?,?,?,?)`, scope.projectId, topic, scopeId(scope), target.revision + 1, target.basis,
      target.summary, savedAt, accept ? 1 : 0, target.sampleShotId ?? null, detail);
    db.run("UPDATE projects SET updated_at=? WHERE id=?", savedAt, scope.projectId);
    return current(db, dir, deps.globalConfig, scope);
  }));
}
