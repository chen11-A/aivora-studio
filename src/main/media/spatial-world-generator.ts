import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { SceneSpatialWorldSchema, type SpatialBackdropMode } from "../../shared/types/spatial-stage";
import { inferTerrainPresetFromScene } from "../../shared/spatial-auto-blocking";
import type {
  GenerateSceneSpatialWorldInput,
  GenerateSceneSpatialWorldResult,
} from "../../shared/types/spatial-stage-ipc";
import {
  authorizeAndReserveBudget,
  markBudgetEntryDispatched, releaseUnsentBudget,
  quotePaidAction,
  settleBudgetEntry,
} from "../jobs/budget-ledger";
import {
  isDepthModel,
  isSpatial3dProtocol,
  runSpatial3dGeneration,
  type Spatial3dRunInput,
} from "../providers/spatial3d-adapter";
import { AmbiguousRemoteError } from "../providers/video-task-runtime";
import { saveContentAddressedBytes } from "../storage/cas-file";
import type { GlobalConfigStore } from "../storage/global-store";
import type { ProjectStore } from "../storage/project-store";
import type { SpatialWorldApproval } from "./spatial-world-approval";
import { trackPaidGeneration } from "../jobs/in-flight-generation";
import { checkOutboundAccess, type OutboundScope } from "../jobs/outbound-check";
import { defaultProviderRateLimiter, resolveProviderGlobalConcurrencyLimit } from "../jobs/provider-rate-limiter";
import { resolveConfinedMediaPath } from "./media-protocol";

/** 每个场景资产同一时间只允许一个云端 3D 任务，防止双击重复计费。 */
const inFlight = new Set<string>();

const MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
};

export type SpatialWorldRoute = {
  providerId: string;
  providerLabel: string;
  protocol: Spatial3dRunInput["protocol"];
  baseUrl: string;
  apiKey: string;
  secondaryKey: string | null;
  modelId: string;
};

export function spatialRouteDigest(route: SpatialWorldRoute): string {
  return createHash("sha256").update(JSON.stringify([
    route.providerId, route.protocol, route.baseUrl, route.modelId, route.providerLabel,
  ])).digest("hex");
}

/** 解析「3D 空间」路由；depth 模式会在同一供应商下自动挑选深度模型。 */
export function resolveSpatialWorldRoute(
  globalConfig: GlobalConfigStore,
  mode: "depth" | "mesh",
): { ok: true; route: SpatialWorldRoute } | { ok: false; message: string } {
  if (mode !== "depth" && mode !== "mesh") return { ok: false, message: "未知空间生成方式。" };
  const binding = globalConfig.getSnapshot().routing.spatial3d ?? null;
  if (!binding) {
    return { ok: false, message: "尚未在模型中心为「3D 空间」能力绑定供应商（fal.ai / Tripo3D / 腾讯混元 3D）" };
  }
  if (binding.source !== "provider") {
    return { ok: false, message: "「3D 空间」能力只支持自定义供应商接入" };
  }
  const creds = globalConfig.getProviderCredentials(binding.sourceId);
  if (!creds) return { ok: false, message: "「3D 空间」路由绑定的供应商已被删除，请重新绑定" };
  if (!creds.view.enabled) return { ok: false, message: `供应商「${creds.view.name}」已停用，请在模型中心启用` };
  if (!creds.apiKey.trim()) return { ok: false, message: `供应商「${creds.view.name}」尚未保存 API Key` };
  const protocol = creds.view.protocol;
  if (!isSpatial3dProtocol(protocol)) {
    return { ok: false, message: "「3D 空间」路由必须绑定 fal-3d / tripo-3d / hunyuan-3d 协议的供应商" };
  }
  if (!creds.view.models.includes(binding.modelId)) return { ok: false, message: "所选模型已不在供应商目录中，请重新选择。" };
  let modelId = binding.modelId;
  if (mode === "depth") {
    if (protocol !== "fal-3d") {
      return { ok: false, message: "真深度浮雕目前只支持 fal.ai（Depth Anything V2）；Tripo / 混元请使用「3D 主体 (.glb)」" };
    }
    if (!isDepthModel(modelId)) {
      const depth = creds.view.models.find((m) => isDepthModel(m));
      if (!depth) return { ok: false, message: "该 fal.ai 供应商未配置深度模型（如 fal-ai/image-preprocessors/depth-anything/v2）" };
      modelId = depth;
    }
  } else if (isDepthModel(modelId)) {
    const mesh = creds.view.models.find((m) => !isDepthModel(m));
    if (!mesh) return { ok: false, message: "该供应商未配置 3D 网格模型（如 fal-ai/trellis-2）" };
    modelId = mesh;
  }
  return {
    ok: true,
    route: {
      providerId: creds.view.id,
      providerLabel: creds.view.name,
      protocol,
      baseUrl: creds.view.baseUrl,
      apiKey: creds.apiKey,
      secondaryKey: creds.secondaryKey,
      modelId,
    },
  };
}

export async function generateSceneSpatialWorld(deps: {
  projects: ProjectStore;
  globalConfig: GlobalConfigStore;
  fetcher?: typeof fetch;
  input: GenerateSceneSpatialWorldInput;
  pollIntervalMs?: number;
  maxPollRounds?: number;
  approval?: SpatialWorldApproval;
}): Promise<GenerateSceneSpatialWorldResult> {
  const { input } = deps;
  const ws = deps.projects.openProject(input.projectId);
  const asset = ws.assets.find((a) => a.id === input.assetId);
  if (!asset || asset.kind !== "scene") {
    return { ok: false, message: "只能为「场景」资产生成 3D 空间" };
  }
  if (!asset.mediaPath) {
    return { ok: false, message: `场景「${asset.name}」还没有锁定的 2D 场景图，请先生成或导入场景图` };
  }
  const absImage = resolveConfinedMediaPath(ws.dirPath, asset.mediaPath);
  if (!absImage) {
    return { ok: false, message: "场景图路径不在项目目录内，已拒绝上传" };
  }
  const mime = MIME_BY_EXT[path.extname(absImage).toLowerCase()];
  if (!mime) return { ok: false, message: "场景图格式不受支持（需 png / jpg / webp）" };

  const resolved = resolveSpatialWorldRoute(deps.globalConfig, input.mode);
  if (!resolved.ok) return { ok: false, message: resolved.message };
  const { route } = resolved;

  const lockKey = `${input.projectId}:${input.assetId}`;
  if (inFlight.has(lockKey)) {
    return { ok: false, message: "该场景已有一个云端 3D 任务在进行中，请等待完成（不会重复提交计费）" };
  }
  inFlight.add(lockKey);
  let ledgerId: string | null = null;
  let dispatched = false;
  let finish: (() => void) | null = null;
  let releaseSlot: (() => void) | null = null;
  try {
    const imageBytes = readFileSync(absImage);
    const sourceSha256 = createHash("sha256").update(imageBytes).digest("hex");
    const scope: OutboundScope = { kinds: ["image"], assetIds: [asset.id], paths: [asset.mediaPath], digests: [sourceSha256] };
    const outbound = checkOutboundAccess(deps.projects, deps.globalConfig, input.projectId,
      { source: "provider", sourceId: route.providerId }, scope, deps.approval?.outbound);
    const assertAccess = () => {
      checkOutboundAccess(deps.projects, deps.globalConfig, input.projectId, outbound, scope, outbound);
      if (deps.approval && (deps.approval.expiresAt <= Date.now() || deps.approval.routeDigest !== spatialRouteDigest(route))) {
        throw new Error("空间生成的连接或授权已变化，请重新确认。");
      }
    };
    assertAccess();
    if (deps.approval && (deps.approval.worldDigest !== createHash("sha256").update(JSON.stringify(asset.spatialWorld ?? null)).digest("hex") || deps.approval.projectId !== input.projectId || deps.approval.assetId !== input.assetId || deps.approval.mode !== input.mode || deps.approval.sourcePath !== asset.mediaPath || deps.approval.sourceSha256 !== sourceSha256 || deps.approval.modelId !== route.modelId || deps.approval.quotedCents !== quotePaidAction({ kind: "spatial3d", modelId: route.modelId }).quotedCents)) return { ok: false, message: "源图、模型或报价已变化，请重新确认。" };
    const inputSha256 = createHash("sha256")
      .update(imageBytes)
      .update(`|${route.protocol}|${route.modelId}|${input.mode}`)
      .digest("hex");
    const quote = quotePaidAction({ kind: "spatial3d", modelId: route.modelId });
    const assertCurrentInput = () => {
      const currentWs = deps.projects.openProject(input.projectId);
      const current = currentWs.assets.find(a => a.id === asset.id && a.kind === "scene");
      const latest = resolveSpatialWorldRoute(deps.globalConfig, input.mode);
      if (!latest.ok || JSON.stringify(latest.route) !== JSON.stringify(route) ||
          currentWs.dirPath !== ws.dirPath || !current?.mediaPath || current.mediaPath !== asset.mediaPath ||
          JSON.stringify(current.spatialWorld) !== JSON.stringify(asset.spatialWorld) ||
          resolveConfinedMediaPath(currentWs.dirPath, current.mediaPath) !== absImage ||
          createHash("sha256").update(readFileSync(absImage)).digest("hex") !== sourceSha256 ||
          quotePaidAction({ kind: "spatial3d", modelId: route.modelId }).quotedCents !== quote.quotedCents)
        throw new Error("源图、空间、模型或费用已变化，请重新确认。");
    };
    try {
      const entry = deps.projects.withProjectDb(input.projectId, (db) =>
        authorizeAndReserveBudget(db, {
          projectId: input.projectId,
          kind: "spatial3d",
          quotedCents: quote.quotedCents,
          inputSha256,
          providerLabel: route.providerLabel,
          modelId: route.modelId,
          note: `场景「${asset.name}」云端 3D 生成（${input.mode}）`,
        }),
      );
      ledgerId = entry.id;
      finish = trackPaidGeneration(input.projectId, entry.id);
      releaseSlot = await defaultProviderRateLimiter.acquire(`${route.protocol}:${route.providerId}`, 4, undefined, { capability: "spatial3d", globalLimit: resolveProviderGlobalConcurrencyLimit(route.protocol, route.baseUrl) });
      assertCurrentInput();
      deps.projects.withProjectDb(input.projectId, (db) => {
        markBudgetEntryDispatched(db, entry, null, assertAccess);
      });
      dispatched = true;
    } catch (budgetErr) {
      if (ledgerId && !dispatched) deps.projects.withProjectDb(input.projectId, (db) => releaseUnsentBudget(db, ledgerId!, "请求未发送"));
      return {
        ok: false,
        providerLabel: route.providerLabel,
        message: budgetErr instanceof Error ? budgetErr.message : String(budgetErr),
      };
    }

    const result = await runSpatial3dGeneration(
      {
        protocol: route.protocol,
        baseUrl: route.baseUrl,
        apiKey: route.apiKey,
        secondaryKey: route.secondaryKey,
        modelId: route.modelId,
        imageBytes,
        imageMime: mime,
        pollIntervalMs: deps.pollIntervalMs ?? 3000,
        maxPollRounds: deps.maxPollRounds ?? 200,
      },
      (url, init) => {
        // Tripo uploads the frame before it submits the billed operation.
        if (init?.method !== "POST") return (deps.fetcher ?? fetch)(url, init);
        if (route.protocol === "tripo-3d" && String(url).endsWith("/generation/image-to-model")) {
          assertCurrentInput();
          assertAccess();
        }
        const send = defaultProviderRateLimiter.monitor(`${route.protocol}:${route.providerId}`, "spatial3d", deps.fetcher ?? fetch);
        return send(url, { ...init, redirect: "error" });
      },
    );
    const saved = saveContentAddressedBytes(ws.dirPath, result.bytes, result.ext, "spatialworld_");
    const backdropMode: SpatialBackdropMode =
      result.kind === "depth_image" ? "depth_mesh" : result.kind === "glb" ? "glb_model" : "gaussian_splat";
    const currentWs = deps.projects.openProject(input.projectId);
    const currentAsset = currentWs.assets.find((item) => item.id === input.assetId && item.kind === "scene");
    if (!currentAsset) throw new Error("结果已生成但场景已删除，请从本地素材恢复");
    let currentSourceSha: string | null = null;
    try {
      const currentPath = currentAsset.mediaPath ? resolveConfinedMediaPath(currentWs.dirPath, currentAsset.mediaPath) : null;
      if (currentPath) currentSourceSha = createHash("sha256").update(readFileSync(currentPath)).digest("hex");
    } catch { /* missing source is not a match */ }
    const stale = Boolean(currentAsset.spatialWorld?.worldAssetPath) || currentAsset.mediaPath !== asset.mediaPath || currentSourceSha !== sourceSha256 || JSON.stringify(currentAsset.spatialWorld) !== JSON.stringify(asset.spatialWorld);
    const prevWorld = currentAsset.spatialWorld ?? SceneSpatialWorldSchema.parse({ terrainPreset: inferTerrainPresetFromScene(null, currentAsset) });
    deps.projects.updateAsset({
      projectId: input.projectId,
      assetId: input.assetId,
      spatialWorld: stale ? { ...prevWorld, candidates: [...(prevWorld.candidates ?? []), { mediaPath: saved.mediaPath, sourcePath: asset.mediaPath, sourceSha256, modelId: route.modelId, backdropMode, createdAt: new Date().toISOString() }] } : { ...prevWorld, backdropMode, worldAssetPath: saved.mediaPath, updatedAt: new Date().toISOString() },
    });
    if (ledgerId) {
      deps.projects.withProjectDb(input.projectId, (db) => {
        settleBudgetEntry(db, ledgerId!, "succeeded", {
          remoteTaskId: result.remoteTaskId,
          note: `已生成 ${backdropMode}`,
        });
      });
    }
    const kindLabel = result.kind === "depth_image" ? "真深度浮雕图" : result.kind === "glb" ? "3D 主体网格 (.glb)" : "3D 点云 (.ply)";
    return {
      ok: true,
      worldAssetPath: saved.mediaPath,
      backdropMode,
      candidateOnly: stale,
      remoteTaskId: result.remoteTaskId,
      providerLabel: route.providerLabel,
      workspace: deps.projects.openProject(input.projectId),
      message: stale ? `已有空间或来源发生变化，${kindLabel}已保存为候选，未替换当前空间。` : `已通过 ${route.providerLabel}（${route.modelId}）为「${asset.name}」生成${kindLabel}，分镜 3D 沙盘将直接加载`,
    };
  } catch (err) {
    if (err instanceof AmbiguousRemoteError || dispatched) {
      if (ledgerId) {
        deps.projects.withProjectDb(input.projectId, (db) => {
          settleBudgetEntry(db, ledgerId!, "unknown", {
            note: "3D 请求已发送，结果或费用待核实。",
          });
        });
      }
      return {
        ok: false,
        ambiguous: true,
        providerLabel: route.providerLabel,
        message: "3D 请求已发送，结果或费用待核实。为避免重复计费不会自动重试，请到供应商控制台核对任务状态。",
      };
    }
    if (ledgerId) {
      deps.projects.withProjectDb(input.projectId, (db) => {
        releaseUnsentBudget(db, ledgerId!, "3D 请求在派发前被拦截");
      });
    }
    return {
      ok: false,
      providerLabel: route.providerLabel,
      message: `云端 3D 生成失败：${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    releaseSlot?.();
    finish?.();
    inFlight.delete(lockKey);
  }
}
