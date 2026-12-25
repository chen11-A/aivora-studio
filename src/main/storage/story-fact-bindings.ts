import { createHash } from "node:crypto";
import type { StoryFactBinding } from "../../shared/types/story-facts";
import type { ProjectStore } from "./project-store";
import type { ProjectWorkspace } from "../../shared/types/domain";
import { listStoryFacts } from "./story-facts";
import { projectStoryFacts } from "./story-fact-projection";
import { resolveShotContinuityPlan } from "../../shared/shot-seam-helpers";

export function previewStoryFactBinding(projects: ProjectStore, input: { projectId: string; shotId: string; branch: string; beforeOrder: number }, workspace?: ProjectWorkspace): StoryFactBinding {
  if (!Number.isInteger(input.beforeOrder) || input.beforeOrder < 0) throw new Error("故事顺序必须为非负整数");
  const ws = workspace ?? projects.openProject(input.projectId);
  if (ws.project.id !== input.projectId) throw new Error("作品事实快照归属不匹配");
  const shot = ws.shots.find((item) => item.id === input.shotId);
  if (!shot) throw new Error("镜头不属于当前作品");
  const all = listStoryFacts(projects, input.projectId, input.branch, ws);
  const events = all.events.filter((event) => event.storyOrder < input.beforeOrder);
  const projected = projectStoryFacts(events);
  const continuityIn = resolveShotContinuityPlan(shot)?.continuityIn;
  let unknown = events.length === 0 || projected.warnings.length > 0 || !shot.propAssetIds?.length;
  let conflict = projected.props.some((p) => p.status === "conflict");
  for (const propId of shot.propAssetIds ?? []) {
    const asset = ws.assets.find((item) => item.id === propId && item.kind === "prop");
    const state = projected.props.find((item) => item.propId === propId);
    if (!asset || !state || state.status !== "known") { unknown = true; continue; }
    const matches = ws.assets.filter((item) => item.kind === "prop" && item.name === asset.name);
    const observations = continuityIn?.propHolders?.filter((item) => item.propName === asset.name) ?? [];
    if (matches.length !== 1 || observations.length !== 1) { unknown = true; continue; }
    const holder = ws.assets.filter((item) => item.kind === "character" && item.name === observations[0]!.holder);
    if (holder.length !== 1 || !observations[0]!.hand || observations[0]!.hand === "unknown") { unknown = true; continue; }
    if (holder[0]!.id !== state.holderId || observations[0]!.hand !== state.hand) conflict = true;
  }
  const status = conflict ? "conflict" : unknown ? "unknown" : "observed";
  const digest = createHash("sha256").update(JSON.stringify({ branch: input.branch, beforeOrder: input.beforeOrder, events, shotId: shot.id, propIds: shot.propAssetIds, continuityIn: continuityIn ?? null, status })).digest("hex");
  return { branch: input.branch, beforeOrder: input.beforeOrder, digest, status, summary: events.map((event) => `${event.storyOrder} · ${event.kind} · ${event.evidence}${event.stale ? " · 来源已变化" : ""}`),
    message: status === "conflict" ? "作品事实与镜头入态冲突，请核对持有人和手别。" : status === "unknown" ? "作品事实或镜头入态不足，持有人/手别待核；知情和实际画面未自动核验。" : "已比较明确绑定的道具入态；知情、同名以外对象和实际画面仍需人工核对。" };
}

export function saveStoryFactBinding(projects: ProjectStore, input: { projectId: string; shotId: string; branch: string; beforeOrder: number; expectedDigest: string }): StoryFactBinding {
  const preview = previewStoryFactBinding(projects, input);
  if (preview.digest !== input.expectedDigest) throw new Error("作品事实或镜头已变化，请重新预览");
  if (preview.status === "conflict") throw new Error(preview.message);
  projects.withProjectDb(input.projectId, (db) => db.run(`INSERT INTO story_fact_shot_bindings (project_id, shot_id, branch, before_order, snapshot_digest, updated_at) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(shot_id) DO UPDATE SET project_id=excluded.project_id, branch=excluded.branch, before_order=excluded.before_order, snapshot_digest=excluded.snapshot_digest, updated_at=excluded.updated_at`,
  input.projectId, input.shotId, input.branch, input.beforeOrder, preview.digest, new Date().toISOString()));
  return preview;
}

export function currentStoryFactBinding(projects: ProjectStore, projectId: string, shotId: string, workspace?: ProjectWorkspace): StoryFactBinding | null {
  const row = projects.withProjectDb(projectId, (db) => db.get<{ branch: string; before_order: number; snapshot_digest: string }>("SELECT branch, before_order, snapshot_digest FROM story_fact_shot_bindings WHERE project_id = ? AND shot_id = ?", projectId, shotId));
  if (!row) return null;
  const current = previewStoryFactBinding(projects, { projectId, shotId, branch: row.branch, beforeOrder: row.before_order }, workspace);
  if (current.digest !== row.snapshot_digest) return { ...current, status: "conflict", message: "作品事实或镜头入态已变化，请重新预览并确认事实绑定。" };
  return current;
}
