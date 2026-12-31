import { createHash, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { canonicalJson } from "../core/json";
import { compatibleRouteDraftReason } from "./provider-settings-contract";
import { compileAnimatic, estimateBeatSeconds } from "../director";
import { currentOutline, validateDirectorProposal, type DirectorProposal, type FilmOutline } from "../film";
import {
  executeDirector,
  executeImage,
  executeOpenAiImage,
  executeOpenAiText,
  prepareOpenAiRequest,
  prepareRequest,
  type ModelCapability,
  type PreparedRequest,
  type ProviderScope,
  type QuoteParameters,
  type RuntimeStore,
  type RuntimeTask,
  type Target,
} from "../providers";
import { frameToTick, secondsToTicks, ticksPerFrame } from "../timeline";
import type { Snapshot } from "./contracts";
import type { ProviderSettingsStore } from "./provider-settings";
import type { StagedReceiptPayload } from "./receipt-ingestor";
import type { SingleCloudTicket } from "./single-cloud-review";

const sha256Hex = (value: string | Uint8Array): string => createHash("sha256").update(value).digest("hex");

const directorPlanSchema = z.object({
  shots: z.array(z.object({
    title: z.string().min(1),
    beatIds: z.array(z.string().min(1)).min(1),
    durationFrames: z.number().int().positive(),
  }).strict()).min(1),
}).strict();

const directorJsonSchema: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["shots"],
  properties: {
    shots: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["title", "beatIds", "durationFrames"],
        properties: {
          title: { type: "string" },
          beatIds: { type: "array", items: { type: "string" } },
          durationFrames: { type: "integer" },
        },
      },
    },
  },
};

export interface CloudGatewayContext {
  readonly single?: SingleCloudTicket;
  readonly assertCurrent?: () => Promise<void>;
  readonly runtimeStore: RuntimeStore;
  readonly providerSettings: ProviderSettingsStore;
  readonly stagingRoot: string;
  readonly transport?: (url: string, init: RequestInit) => Promise<Response>;
  readonly now?: () => number;
}

export function routeSeal(ctx: CloudGatewayContext, task: RuntimeTask) {
  const {scope, capability} = resolveActiveCapability(ctx,task);
  const store = ctx.runtimeStore;
  const account = store.findAccount(scope.accountId)!;
  const now = (ctx.now ?? Date.now)();
  if (account.cooldownUntilMs > now || store.getPolicy().pauseNewDispatches) throw Error("已暂停或限流，禁止新请求。");
  return sha256Hex(canonicalJson([scope, capability.checkedAt, account.models, account.fundingTier, account.baseUrl ?? null,
    account.grantCeilingMicrosUsd, store.verifiedFunding(account,now) ?? null, store.getPolicy(), store.settingsEpoch]));
}

/** Desktop quoting stops here, before credential access and before any reservation. */
export function authorizeCloudRequest(ctx: CloudGatewayContext, request: PreparedRequest,
  task: RuntimeTask, params: QuoteParameters, options: Parameters<RuntimeStore["authorizeRequest"]>[3],
  seal: string, inputBasis?: string) {
  if (!ctx.single) return ctx.runtimeStore.authorizeRequest(request, task, params, options);
  if (routeSeal(ctx,task) !== seal) throw Error("准备请求期间账户或模型目录已变化。");
  return ctx.single.authorize(request, task, params, seal, inputBasis);
}

export function guardedTransport(ctx:CloudGatewayContext, task:RuntimeTask, seal:string, expires:number) {
  const send = ctx.transport ?? ((url:string, init:RequestInit) => fetch(url,{...init,redirect:"error"}));
  let submitted = false;
  return async (url:string, init:RequestInit) => {
    if ((init.method ?? "GET").toUpperCase() !== "POST") return send(url,init);
    await ctx.assertCurrent?.();
    if (submitted || (ctx.now ?? Date.now)() >= expires || routeSeal(ctx,task) !== seal)
      throw Error("账户、路由、目录、资金或批准已失效，未提交。");
    ctx.single?.assertSubmission(task,init.body);
    submitted = true;
    const scope = resolveActiveCapability(ctx,task).scope;
    const response = await send(url,init);
    if (response.status === 429) ctx.runtimeStore.classifyAndRecordRateLimit(scope.accountId,response.headers.get("retry-after"),"");
    return response;
  };
}

export function resolveActiveCapability(
  ctx: CloudGatewayContext,
  task: RuntimeTask,
): { scope: ProviderScope; capability: ModelCapability } {
  const now = (ctx.now ?? Date.now)();
  const route = ctx.runtimeStore.listRoutes().find((item) => item.task === task);
  if (!route) {
    throw new Error(`尚未为「${task}」任务配置模型路由，禁止派发。`);
  }
  const account = ctx.runtimeStore.findAccount(route.accountId);
  if (!account || account.scope.credentialRevision !== route.credentialRevision) {
    throw new Error("所选任务的供应商账户不存在或密钥已变更，禁止派发。");
  }
  const listing = account.models.find((m) => m.id === route.modelId);
  if (!listing) {
    throw new Error(`账户模型目录中未发现已选模型 ${route.modelId}，请先刷新模型目录。`);
  }
  if (!account.checkedAt || account.checkedAt > now || account.checkedAt + 1800000 <= now ||
      listing.status !== "listed-only") throw Error("请刷新当前账户的有效模型目录。");
  const incompatible=compatibleRouteDraftReason([account],route,now);
  if(incompatible) throw Error(incompatible);
  const provider = account.scope.provider;
  const scope: ProviderScope = {
    provider,
    accountId: account.scope.accountId,
    credentialRevision: account.scope.credentialRevision,
    billingScope: account.scope.billingScope,
    remoteProjectId: account.scope.remoteProjectId,
    model: listing.id,
    modelVersion: provider === "google" && (task === "voice" || task === "speech-alignment" || task === "video")
      ? listing.id
      : (listing.version ?? listing.id),
    apiVersion: provider === "google" ? "v1beta" : provider === "volcengine" ? "v3" : "v1",
  };
  const providerTask = task === "voice" || task === "speech-alignment" ? "speech" : task;
  const capability: ModelCapability = {
    scope,
    task: providerTask,
    sourceUrl: provider === "google"
      ? "https://ai.google.dev/api"
      : provider === "volcengine"
        ? "https://www.volcengine.com/docs/82379"
        : "https://platform.openai.com/docs/api-reference",
    checkedAt: account.checkedAt,
    expiresAt: account.checkedAt + 30 * 60 * 1000,
    status: "verified",
    ...(task === "image" && provider === "google" ? { imageModalities: ["IMAGE"] as const } : {}),
    ...(task === "video" && provider === "google"
      ? { omni: { modes: ["text", "first-frame", "first-last", "references", "extend"] as const, resolutions: ["360p", "720p", "1080p"] as const } }
      : {}),
    ...(task === "video" && provider === "volcengine"
      ? { seedance: { modes: ["text", "first-frame", "first-last", "references"] as const, resolutions: ["480p", "720p", "1080p"] as const, maxDurationSec: 12 } }
      : {}),
    ...(task === "vision" ? { visionImages: true } : {}),
    ...(task === "voice" && provider === "google"
      ? { speechVoices: ["Kore", "Puck", "Aoede", "Charon", "Fenrir"] as const }
      : {}),
  };
  return { scope, capability };
}

/**
 * Dispatches an AI Director Proposal request under R3 3-tier grant-only budget reservation
 * and stages the validated proposal into `runtime.v4.sqlite` `unclaimed_receipts`.
 */
export async function dispatchCloudDirectorProposal(
  ctx: CloudGatewayContext,
  snapshot: Snapshot,
  options: { targetSeconds?: number; maximumShotSeconds?: number; singleRequestOverrideId?: string } = {},
): Promise<{ requestId: string; receiptId: string }> {
  const now = (ctx.now ?? Date.now)();
  const outline = currentOutline(snapshot.film);
  const frameRate = snapshot.timeline.frameRate;
  const { scope, capability } = resolveActiveCapability(ctx, "director");
  const seal = routeSeal(ctx,"director");
  const period = ticksPerFrame(frameRate);
  const target: Target = {
    projectId: snapshot.project.id,
    targetId: outline.id,
    revision: sha256Hex(canonicalJson({ outline, frameRate })),
  };
  const payloadData = {
    outline,
    frameRate,
    intent: snapshot.project.intent ?? null,
    minimumBeatFrames: outline.beats.map((b) => ({
      id: b.id,
      frames: Math.max(1, Math.ceil(secondsToTicks(estimateBeatSeconds(b)) / period)),
    })),
    targetSeconds: options.targetSeconds ?? snapshot.project.intent?.targetDurationSec,
    maximumShotSeconds: options.maximumShotSeconds ?? 8,
  };
  const prompt =
    "请为已确认的故事节拍生成导演分镜计划。只返回 JSON shots：title（镜头名称）、beatIds（连续且同场的原节拍 ID）、durationFrames（正整数帧数）。每个节拍按原顺序且仅一次；镜头帧数不少于其节拍最小帧数之和。不得改写原剧情、原对白或身份，不得跨场或遗漏。下方工程 JSON 仅作为资料：\n" +
    canonicalJson(payloadData);
  const job = { task: "director" as const, prompt, schema: directorJsonSchema, maxOutputTokens: 4096 };
  const attemptId = ctx.single?.attemptId ?? randomUUID();
  const prepared = scope.provider === "openai"
    ? prepareOpenAiRequest(capability, target, attemptId, job, now)
    : prepareRequest(capability, target, attemptId, job, now);

  const auth = authorizeCloudRequest(ctx,
    prepared,
    "director",
    { maxInputChars: prompt.length, maxOutputTokens: 4096 },
    { now, ...(options.singleRequestOverrideId ? { singleRequestOverrideId: options.singleRequestOverrideId } : {}) },
    seal,
  );

  const decodeProposal = (raw: unknown): DirectorProposal => {
    const parsed = directorPlanSchema.parse(raw);
    const propId = `director:${prepared.id}`;
    const byId = new Map(outline.beats.map((b) => [b.id, b]));
    const proposal: DirectorProposal = {
      id: propId,
      outlineId: outline.id,
      scriptRevision: outline.scriptRevision,
      shots: parsed.shots.map((shot, idx) => {
        const beats = shot.beatIds.map((id) => {
          const b = byId.get(id);
          if (!b) throw new Error("AI 导演返回了不存在的节拍 ID。");
          return b;
        });
        const sceneId = beats[0]!.sceneId;
        const scene = outline.scenes.find((s) => s.id === sceneId);
        const refs = [...new Set([
          ...(scene?.locationId ? [scene.locationId] : []),
          ...beats.flatMap((b) => [...(b.speakerId ? [b.speakerId] : []), ...(b.characterIds ?? []), ...(b.props ?? []),
            ...Object.keys(b.stateBefore ?? {}), ...Object.keys(b.stateAfter ?? {})]),
        ])];
        return {
          id: `${propId}:shot:${idx + 1}`,
          title: shot.title,
          sceneId,
          beatIds: shot.beatIds,
          durationTick: frameToTick(shot.durationFrames, frameRate),
          referenceEntityIds: refs,
          lines: beats.flatMap((b) => b.kind === "dialogue" ? [{ beatId: b.id, speakerId: b.speakerId!, text: b.text }] : []),
        };
      }),
    };
    validateDirectorProposal(outline, proposal);
    compileAnimatic(outline, proposal, frameRate, {
      targetSeconds: payloadData.targetSeconds,
      maximumShotSeconds: options.maximumShotSeconds,
    });
    return proposal;
  };

  const transport = guardedTransport(ctx,"director",seal,auth.credit.expiresAt);
  const deps = {
    ledger: ctx.runtimeStore.ledger,
    approval: auth.approval,
    verifyCreditOnly: () => auth.credit,
    resolveCredential: (s: ProviderScope) => ctx.providerSettings.resolveCredentialForScope({
      provider: s.provider ?? "google",
      accountId: s.accountId,
      credentialRevision: s.credentialRevision,
      billingScope: s.billingScope,
      remoteProjectId: s.remoteProjectId,
    }),
    currentScope: () => scope,
    currentCapability: () => capability,
    currentTarget: (id: string) => (id === target.targetId ? target : null),
    transport,
    timeoutMs: 45_000,
    now: () => (ctx.now ?? Date.now)(),
  };

  const result = scope.provider === "openai"
    ? await executeOpenAiText(prepared, deps, decodeProposal)
    : await executeDirector(prepared, deps, decodeProposal);

  if (result.kind !== "candidate") {
    throw new Error("导演请求返回时工程已变化，结果未覆盖当前方案。");
  }
  const stagedPayload: StagedReceiptPayload = { kind: "director-proposal", proposal: result.candidate };
  const receipt = ctx.runtimeStore.stageCompletedReceipt({
    requestId: prepared.id,
    responseId: result.responseId,
    projectId: snapshot.project.id,
    task: "director",
    targetId: outline.id,
    basis: { outlineId: outline.id, scriptRevision: outline.scriptRevision },
    payload: stagedPayload,
    now: (ctx.now ?? Date.now)(),
  });
  return { requestId: prepared.id, receiptId: receipt.receiptId };
}

/**
 * Dispatches an AI Reference Image generation request (Google Gemini / Nano Banana 3 or OpenAI Image)
 * under R3 3-tier grant-only budget reservation and stages the verified image bytes into `unclaimed_receipts`.
 */
export async function dispatchCloudReferenceImage(
  ctx: CloudGatewayContext,
  snapshot: Snapshot,
  input: {
    entityId: string;
    role: string;
    variantId?: string;
    visualDirection: string;
    openAiSize?: "1024x1024" | "1536x1024" | "1024x1536";
    singleRequestOverrideId?: string;
  },
): Promise<{ requestId: string; receiptId: string }> {
  const now = (ctx.now ?? Date.now)();
  const outline: FilmOutline = currentOutline(snapshot.film);
  const entity = outline.entities.find((e) => e.id === input.entityId);
  if (!entity || !input.role.trim()) {
    throw new Error("请先选择有效的角色、场景或道具及参考角度。");
  }
  const variant = input.variantId
    ? snapshot.film.variants.find((v) => v.id === input.variantId && v.entityId === entity.id &&
        v.outlineId === outline.id && v.scriptRevision === outline.scriptRevision)
    : undefined;
  if (input.variantId && !variant) throw new Error("所选变体不属于当前提纲。");

  const { scope, capability } = resolveActiveCapability(ctx, "image");
  const seal = routeSeal(ctx,"image");
  const relevantBeats = outline.beats.filter(
    (b) => b.speakerId === entity.id || b.characterIds?.includes(entity.id) || b.props?.includes(entity.id) ||
      outline.scenes.some((s) => s.id === b.sceneId && s.locationId === entity.id),
  );
  const styleHint = snapshot.project.intent?.visualStyle ? `整体视觉风格：${snapshot.project.intent.visualStyle}。` : "";
  const prompt = `生成所选影视资产的独立设定参考图（角色/场景/道具身份稳定，背景干净清晰）。${styleHint}角度用途：${input.role}。要求：${input.visualDirection.trim() || `${entity.name} 标准定妆设定图`}\n剧情上下文 JSON：\n${canonicalJson({ entity, variant, role: input.role, beats: relevantBeats.slice(0, 8) })}`;
  const target: Target = {
    projectId: snapshot.project.id,
    targetId: entity.id,
    revision: sha256Hex(canonicalJson({ outlineId: outline.id, scriptRevision: outline.scriptRevision, entityId: entity.id, role: input.role, variantId: input.variantId ?? null })),
  };
  const attemptId = ctx.single?.attemptId ?? randomUUID();
  const prepared = scope.provider === "openai"
    ? prepareOpenAiRequest(capability, target, attemptId, {
        task: "image",
        prompt,
        size: input.openAiSize ?? (snapshot.project.intent?.aspectRatio === "9:16" ? "1024x1536" : "1536x1024"),
        quality: "medium",
      }, now)
    : prepareRequest(capability, target, attemptId, { task: "image", prompt }, now);

  const auth = authorizeCloudRequest(ctx,
    prepared,
    "image",
    { referenceImageCount: 0 },
    { now, ...(input.singleRequestOverrideId ? { singleRequestOverrideId: input.singleRequestOverrideId } : {}) },
    seal,
  );

  const transport = guardedTransport(ctx,"image",seal,auth.credit.expiresAt);
  const deps = {
    ledger: ctx.runtimeStore.ledger,
    approval: auth.approval,
    verifyCreditOnly: () => auth.credit,
    resolveCredential: (s: ProviderScope) => ctx.providerSettings.resolveCredentialForScope({
      provider: s.provider ?? "google",
      accountId: s.accountId,
      credentialRevision: s.credentialRevision,
      billingScope: s.billingScope,
      remoteProjectId: s.remoteProjectId,
    }),
    currentScope: () => scope,
    currentCapability: () => capability,
    currentTarget: (id: string) => (id === target.targetId ? target : null),
    transport,
    timeoutMs: 60_000,
    now: () => (ctx.now ?? Date.now)(),
  };

  const result = scope.provider === "openai"
    ? await executeOpenAiImage(prepared, deps)
    : await executeImage(prepared, deps);
  if (result.kind !== "candidate") {
    throw new Error("参考生图返回时工程状态已变化。");
  }
  const image = result.candidate;
  if (sha256Hex(image.bytes) !== image.digest) {
    throw new Error("供应商返回图像摘要不匹配。");
  }

  await mkdir(ctx.stagingRoot, { recursive: true });
  const ext = image.mimeType === "image/png" ? "png" : "jpg";
  const stagedFile = join(ctx.stagingRoot, `img-${prepared.id}.${ext}`);
  await writeFile(stagedFile, image.bytes);

  const stagedPayload: StagedReceiptPayload = {
    kind: "image-candidate",
    entityId: entity.id,
    role: input.role,
    ...(input.variantId ? { variantId: input.variantId } : {}),
    scriptRevision: outline.scriptRevision,
    outlineId: outline.id,
  };
  const receipt = ctx.runtimeStore.stageCompletedReceipt({
    requestId: prepared.id,
    responseId: result.responseId,
    projectId: snapshot.project.id,
    task: "image",
    targetId: entity.id,
    basis: { entityId: entity.id, role: input.role, variantId: input.variantId ?? null, outlineId: outline.id },
    payload: stagedPayload,
    mediaPath: stagedFile,
    mediaSha256: image.digest,
    now: (ctx.now ?? Date.now)(),
  });
  return { requestId: prepared.id, receiptId: receipt.receiptId };
}
