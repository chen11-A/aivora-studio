import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import type { GenerateSceneSpatialWorldInput, PrepareSceneSpatialWorldResult } from "../../shared/types/spatial-stage-ipc";
import { quotePaidAction } from "../jobs/budget-pricing";
import { sha256FileSyncChunked } from "../storage/cas-file";
import type { GlobalConfigStore } from "../storage/global-store";
import type { ProjectStore } from "../storage/project-store";
import { resolveConfinedMediaPath } from "./media-protocol";
import { resolveSpatialWorldRoute } from "./spatial-world-generator";

export type SpatialWorldApproval = { projectId: string; assetId: string; mode: "depth" | "mesh"; sourcePath: string; sourceSha256: string; providerLabel: string; modelId: string; quotedCents: number; worldDigest: string; routeDigest: string; expiresAt: number };
const prepared = new Map<string, SpatialWorldApproval>();

function resolveCurrent(projects: ProjectStore, config: GlobalConfigStore, input: GenerateSceneSpatialWorldInput): SpatialWorldApproval {
  const ws = projects.openProject(input.projectId);
  const asset = ws.assets.find((item) => item.id === input.assetId && item.kind === "scene");
  if (!asset?.mediaPath) throw new Error("场景缺少可用源图");
  const absolute = resolveConfinedMediaPath(ws.dirPath, asset.mediaPath);
  if (!absolute || !existsSync(absolute)) throw new Error("场景源图不存在");
  const resolved = resolveSpatialWorldRoute(config, input.mode);
  if (!resolved.ok) throw new Error(resolved.message);
  const route = resolved.route;
  return { projectId: input.projectId, assetId: input.assetId, mode: input.mode, sourcePath: asset.mediaPath, worldDigest: createHash("sha256").update(JSON.stringify(asset.spatialWorld ?? null)).digest("hex"), sourceSha256: sha256FileSyncChunked(absolute), providerLabel: route.providerLabel, modelId: route.modelId, quotedCents: quotePaidAction({ kind: "spatial3d", modelId: route.modelId }).quotedCents, routeDigest: createHash("sha256").update(JSON.stringify([route.providerId, route.protocol, route.baseUrl, route.apiKey, route.secondaryKey, route.modelId])).digest("hex"), expiresAt: Date.now() + 300_000 };
}

export function prepareSpatialWorldApproval(projects: ProjectStore, config: GlobalConfigStore, input: GenerateSceneSpatialWorldInput): PrepareSceneSpatialWorldResult {
  try {
    const plan = resolveCurrent(projects, config, input);
    const approvalId = `spatial_${randomUUID()}`;
    prepared.set(approvalId, plan);
    while (prepared.size > 256) prepared.delete(prepared.keys().next().value!);
    return { ok: true, approvalId, providerLabel: plan.providerLabel, modelId: plan.modelId, quotedCents: plan.quotedCents, sourceSha256: plan.sourceSha256, message: "请核对实际模型、费用与源图后确认。" };
  } catch (error) { return { ok: false, message: error instanceof Error ? error.message : String(error) }; }
}

export function consumeSpatialWorldApproval(projects: ProjectStore, config: GlobalConfigStore, input: GenerateSceneSpatialWorldInput): SpatialWorldApproval {
  const plan = input.approvalId ? prepared.get(input.approvalId) : undefined;
  if (input.approvalId) prepared.delete(input.approvalId);
  if (!plan || plan.expiresAt <= Date.now()) throw new Error("生成计划未确认或已过期，请重新准备。");
  const current = resolveCurrent(projects, config, input);
  if (plan.projectId !== current.projectId || plan.assetId !== current.assetId || plan.mode !== current.mode || plan.sourcePath !== current.sourcePath || plan.sourceSha256 !== current.sourceSha256 || plan.worldDigest !== current.worldDigest || plan.routeDigest !== current.routeDigest || plan.quotedCents !== current.quotedCents) throw new Error("源图、空间、模型、授权或费用已变化，请重新确认。");
  return plan;
}
