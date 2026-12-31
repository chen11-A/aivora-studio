import { planHash } from "./cloud-review";
import { shotStudio } from "../stage/studio";
import { createHash, randomUUID } from "node:crypto";
import { bindVideoReturn, stageVideoReturn, withVideoOrder, type ReturnPlan } from "./video-order";
import { join } from "node:path";
import { canonicalJson } from "../core/json";
import { currentDirectorProposal } from "../film";
import type { MediaTools, ResolveMedia } from "../media";
import type { BatchReview } from "../production/batch-review";
import {
  classifyGenerationFailure,
  compilePartialReshootPlan,
  compileShotContinuationPlan,
  type ContinuationPlan,
  type PartialReshootMode,
} from "../production/continuation";
import {
  OMNI_MODEL_ID,
  prepareOmniVideoRequest,
  prepareSeedanceVideoRequest,
  quoteMaxCostCeiling,
  resumeOmniVideo,
  resumeSeedanceVideo,
  submitOmniVideo,
  submitSeedanceVideo,
  type OmniJobResult,
  type ProviderScope,
  type SeedanceResolution,
  type Target,
  type VideoCandidate,
} from "../providers";
import { ticksToSeconds } from "../timeline";
import { authorizeCloudRequest, resolveActiveCapability, routeSeal, guardedTransport, type CloudGatewayContext } from "./cloud-gateway";
import type { Snapshot } from "./contracts";

const sha256Hex = (value: string | Uint8Array): string => createHash("sha256").update(value).digest("hex");

export interface CloudVideoGatewayOptions {
  readonly review?: BatchReview;
  readonly resolution?: "360p" | "480p" | "720p" | "1080p";
  readonly reshootMode?: PartialReshootMode;
  readonly splitAtFrame?: number;
  readonly nextShotId?: string;
  readonly instruction?: string;
  readonly pollIntervalMs?: number;
  readonly maxPolls?: number;
  readonly singleRequestOverrideId?: string;
  readonly overrideUpstreamVideoPath?: { path: string; durationTick: number };
  readonly signal?: AbortSignal;
}

export interface DispatchedVideoOutcome {
  readonly shotId: string;
  readonly requestId: string;
  readonly receiptId?: string;
  readonly stagedVideoPath?: string;
  readonly durationTick?: number;
  readonly status: "succeeded" | "failed";
  readonly error?: string;
  readonly failureCategory?: ReturnType<typeof classifyGenerationFailure>;
}

/**
 * Evaluates whether a deterministic `BatchReview` is eligible for Grant-Only cloud video dispatch
 * without mutating state. Keeps `canDispatch: false` and `funding: "unverified"` whenever no verified
 * Tier 1 / Tier 2 video route is configured.
 */
export function inspectBatchDispatchEligibility(
  ctx: CloudGatewayContext,
  snapshot: Snapshot,
  review: BatchReview,
): BatchReview {
  const now = (ctx.now ?? Date.now)();
  const policy = ctx.runtimeStore.getPolicy();
  if (policy.pauseNewDispatches) {
    return { ...review, funding: "unverified", canDispatch: false, reason: "全局新云端派发已暂停。" };
  }
  let resolved;
  try {
    resolved = resolveActiveCapability(ctx, "video");
  } catch {
    return review;
  }
  const account = ctx.runtimeStore.findAccount(resolved.scope.accountId);
  if (!account) return review;
  if (account.scope.provider === "google" && resolved.scope.model !== OMNI_MODEL_ID) {
    return { ...review, funding: "unverified", canDispatch: false, reason: "Google 视频路由需使用已验证的 Omni 协议模型，或切换火山方舟 Seedance。" };
  }
  if (account.cooldownUntilMs && account.cooldownUntilMs > now) {
    return { ...review, funding: "unverified", canDispatch: false, reason: "视频供应商账户处于限流冷却期。" };
  }
  if (account.fundingTier !== "tier1_zero_paid" && account.fundingTier !== "tier2_isolated_grant") {
    return { ...review, funding: "unverified", canDispatch: false, reason: "账户未完成赠金隔离验证（Tier 3 默认禁止派发）。" };
  }

  if (!ctx.runtimeStore.verifiedFunding(account,now)) return {...review,canDispatch:false,reason:"未取得独立资金证明"};
  const proposal = currentDirectorProposal(snapshot.film);
  const res = account.scope.provider === "volcengine" ? "720p" : "720p";
  let totalCeiling = 0;
  for (const job of review.jobs) {
    const shot = proposal?.shots.find((s) => s.id === job.shotId);
    const sec = Math.max(3, Math.min(12, Math.round(ticksToSeconds(shot?.durationTick ?? 960_000))));
    const quote = quoteMaxCostCeiling(account.scope.provider, resolved.scope.model, "video", {
      durationSec: sec,
      resolution: res,
      referenceImageCount: job.referenceCandidateIds.length,
    });
    if (!quote) {
      return { ...review, funding: "unverified", canDispatch: false, reason: `模型 ${resolved.scope.model} 缺少确定性费用上界表。` };
    }
    totalCeiling += quote.maxMicrosUsd;
  }

  if (account.fundingTier === "tier2_isolated_grant") {
    const usage = ctx.runtimeStore.ledger.scopeUsage(account.scope.billingScope);
    const remaining = Math.max(0, account.grantCeilingMicrosUsd - usage.heldMicrosUsd - usage.settledMicrosUsd);
    if (totalCeiling > remaining) {
      return {
        ...review,
        funding: "tier2_isolated_grant",
        canDispatch: false,
        estimatedCeilingMicrosUsd: totalCeiling,
        reason: "剩余隔离赠金额度不足以覆盖本批次最大费用上界。",
      };
    }
  }

  return {
    ...review,
    funding: account.fundingTier,
    canDispatch: true,
    estimatedCeilingMicrosUsd: totalCeiling,
  };
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("视频轮询已取消。"));
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(new Error("视频轮询已取消。"));
    }, { once: true });
  });

/**
 * Dispatches a single shot's continuity-compiled (or partial-reshoot) cloud video request
 * through either Volcengine Ark Seedance or Google Omni, staging the returned MP4 in `runtime.v4.sqlite`.
 */
export async function dispatchCloudShotVideo(
  ctx: CloudGatewayContext,
  snapshot: Snapshot,
  resolveMedia: ResolveMedia,
  tools: MediaTools,
  shotId: string,
  options: CloudVideoGatewayOptions = {},
): Promise<DispatchedVideoOutcome> {
  const now = () => (ctx.now ?? Date.now)();
  const { scope, capability } = resolveActiveCapability(ctx, "video");
  const seal = routeSeal(ctx,"video");
  const account = ctx.runtimeStore.findAccount(scope.accountId);
  const proposal = currentDirectorProposal(snapshot.film);
  const outline = snapshot.film.outline;
  if (!proposal || !outline) throw new Error("请先采用当前剧本的导演方案。");

  const planStagingDir = join(ctx.stagingRoot, "continuation-frames", randomUUID());
  const plan: ContinuationPlan = options.reshootMode
    ? await compilePartialReshootPlan(
        snapshot,
        {
          shotId,
          reshootMode: options.reshootMode,
          splitAtFrame: options.splitAtFrame,
          nextShotId: options.nextShotId,
          instruction: options.instruction,
        },
        capability,
        resolveMedia,
        planStagingDir,
        tools,
        options.signal,
      )
    : await compileShotContinuationPlan(
        snapshot,
        shotId,
        capability,
        resolveMedia,
        planStagingDir,
        tools,
        { overrideUpstreamVideoPath: options.overrideUpstreamVideoPath },
        options.signal,
      );

  const reviewed = options.review?.entries?.find(e=>e.shotId===shotId);
  if (options.review && (!reviewed || reviewed.hash!==planHash(plan,seal) || now()>=(options.review.expiresAt??0)))
    throw Error("批准已过期，或参考内容、模型、资金、镜头已变化。");
  const isVolc = scope.provider === "volcengine";
  const resolution = options.resolution ?? (isVolc ? "720p" : "720p");
  const attemptId = ctx.single?.attemptId ?? randomUUID();
  const target: Target = {
    projectId: snapshot.project.id,
    targetId: `${shotId}:${attemptId}`,
    revision: sha256Hex(canonicalJson({
      shotId,
      proposalId: proposal.id,
      outlineId: outline.id,
      scriptRevision: snapshot.film.scriptRevision,
      mode: plan.mode,
      refShas: plan.references.map((r) => r.sha256),
    })),
  };

  const prepared = isVolc
    ? prepareSeedanceVideoRequest(capability, target, attemptId, {
        mode: plan.mode,
        prompt: plan.prompt,
        durationSeconds: plan.durationSeconds,
        resolution: (resolution === "360p" ? "480p" : resolution) as SeedanceResolution,
        aspectRatio: plan.aspectRatio,
        references: plan.references,
      }, now())
    : prepareOmniVideoRequest(capability, target, attemptId, {
        mode: plan.mode,
        prompt: plan.prompt,
        durationSeconds: plan.durationSeconds,
        resolution: resolution === "480p" ? "360p" : resolution,
        aspectRatio: plan.aspectRatio,
        references: plan.references,
      }, now());

  const auth = authorizeCloudRequest(ctx,
    prepared,
    "video",
    {
      durationSec: plan.durationSeconds,
      resolution: isVolc && resolution === "360p" ? "480p" : resolution,
      referenceImageCount: plan.references.length,
    },
    { now: now(), ...(options.review?.paid ? {singleRequestOverrideId:prepared.id} : options.singleRequestOverrideId ? { singleRequestOverrideId: options.singleRequestOverrideId } : {}) },
    seal, planHash(plan,seal),
  );

  if (reviewed && auth.quote && auth.quote.maxMicrosUsd !== reviewed.ceiling) throw Error("报价已变化。");
  const transport = guardedTransport(ctx,"video",seal,Math.min(auth.credit.expiresAt,options.review?.expiresAt??Infinity));
  return withVideoOrder<DispatchedVideoOutcome>(prepared.id, async () => {
    let origin:ReturnPlan | undefined;
    const result:{staged?:Awaited<ReturnType<typeof stageVideoReturn>>}={};
    const checkOwner=async()=>{
      await ctx.assertCurrent?.();
      const live=ctx.runtimeStore.findAccount(scope.accountId);
      if(!live || live.scope.credentialRevision!==scope.credentialRevision || live.scope.provider!==scope.provider ||
          live.scope.billingScope!==scope.billingScope || live.scope.remoteProjectId!==scope.remoteProjectId ||
          live.baseUrl!==account?.baseUrl) throw Error("原单账户已变更，保留受理号。");
    };

    const sharedDeps = {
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
      currentCapability: () => capability,
      currentTarget: (id: string) => (id === target.targetId ? target : null),
      transport: async (url:string,init:RequestInit) => {
        if(init.method==="POST") {
          origin = bindVideoReturn(ctx.runtimeStore,prepared,{
            projectId:snapshot.project.id, revision:snapshot.revision, jobId:attemptId,
            mode:plan.mode, continuityMode:plan.continuityMode, requestHash:sha256Hex(prepared.body),
            selected:plan.selectedReferenceIds??[], sent:plan.references.map(r=>r.sha256),
            basis:{shotId, scriptRevision:snapshot.film.scriptRevision, outlineId:outline.id,
              proposalId:proposal.id, referenceCandidateIds:plan.selectedReferenceIds??plan.referenceCandidateIds},
          });
        } else await checkOwner();
        return transport(url,init);
      },
      timeoutMs: 60_000,
      signal: options.signal,
      now,
      persistCandidate: async (val: { requestId: string; responseId: string; candidate: VideoCandidate }) => {
        if(!origin || val.requestId!==prepared.id)throw Error("视频回执与原单不一致。");
        result.staged=await stageVideoReturn(ctx,tools,origin,val,checkOwner,options.signal);
      },
    };

    let jobResult: OmniJobResult = isVolc
      ? await submitSeedanceVideo(prepared, { ...sharedDeps, ...(account?.baseUrl ? { baseUrl: account.baseUrl } : {}) })
      : await submitOmniVideo(prepared, sharedDeps);

    const pollIntervalMs = options.pollIntervalMs ?? 1500;
    const maxPolls = options.maxPolls ?? 40;
    let polls = 0;
    while (jobResult.kind === "pending" && polls < maxPolls) {
      await sleep(pollIntervalMs, options.signal);
      polls += 1;
      jobResult = isVolc
        ? await resumeSeedanceVideo(prepared.id, { ...sharedDeps, ...(account?.baseUrl ? { baseUrl: account.baseUrl } : {}) })
        : await resumeOmniVideo(prepared.id, sharedDeps);
    }
    if(result.staged) return {shotId,requestId:prepared.id,status:"succeeded",...result.staged};
    const message="message" in jobResult?jobResult.message:"未取得完整回片。";
    const error=message+" 请在本工程的云端原单中核对，勿重新提交。";
    return {shotId,requestId:prepared.id,status:"failed",error,failureCategory:classifyGenerationFailure(error)};
  });
}

/**
 * Bounded-concurrency DAG scheduler for batch shot video generation:
 * - Same-camera downstream shots wait for their upstream shot in the batch so its exact tail frame can relay.
 * - Independent shots execute concurrently up to `maxConcurrency` and tolerate out-of-order completion
 *   without overwriting manual edits on any shot.
 */
export async function dispatchCloudVideoBatch(
  ctx: CloudGatewayContext,
  snapshot: Snapshot,
  resolveMedia: ResolveMedia,
  tools: MediaTools,
  shotIds: readonly string[],
  options: CloudVideoGatewayOptions & { readonly maxConcurrency?: number } = {},
): Promise<DispatchedVideoOutcome[]> {
  const proposal = currentDirectorProposal(snapshot.film);
  if (!proposal) throw new Error("请先采用导演分镜方案。");
  const maxConcurrency = Math.max(1, Math.min(4, options.maxConcurrency ?? 2));
  const batchSet = new Set(shotIds);

  // Determine upstream same-camera dependencies within this batch.
  const depOf = new Map<string, string>();
  for (const id of shotIds) {
    const idx = proposal.shots.findIndex((s) => s.id === id);
    if (idx <= 0) continue;
    const shot = proposal.shots[idx]!;
    const prev = proposal.shots[idx - 1]!;
    const mode = shotStudio(snapshot,shot).continuityMode ?? shot.continuityMode ?? (prev.sceneId !== shot.sceneId ? "cross-scene" : shot.category === "reaction" || prev.category !== shot.category ? "camera-switch" : "same-camera");
    if (mode === "same-camera" && prev.sceneId === shot.sceneId && batchSet.has(prev.id)) {
      depOf.set(shot.id, prev.id);
    }
  }

  const completed = new Map<string, DispatchedVideoOutcome>();
  const running = new Set<string>();
  const remaining = new Set(shotIds);
  const outcomes: DispatchedVideoOutcome[] = [];

  await new Promise<void>((resolve) => {
    const pump = () => {
      if (remaining.size === 0 && running.size === 0) {
        resolve();
        return;
      }
      for (const id of [...remaining]) {
        if (running.size >= maxConcurrency) break;
        const dep = depOf.get(id);
        if (dep && !completed.has(dep)) continue;
        remaining.delete(id);
        running.add(id);
        const upstream = dep ? completed.get(dep) : undefined;
        if (options.signal?.aborted || upstream) {
          const blocked:DispatchedVideoOutcome = {shotId:id,requestId:"",status:"failed",
            error:upstream?.status==="succeeded"?"新回片未采用及复核，禁止自动承接。":"上游失败或已取消，未派发。"};
          completed.set(id,blocked);outcomes.push(blocked);running.delete(id);
          queueMicrotask(pump);
          continue;
        }
        void dispatchCloudShotVideo(ctx, snapshot, resolveMedia, tools, id, options).then(
          (outcome) => {
            running.delete(id);
            completed.set(id, outcome);
            outcomes.push(outcome);
            pump();
          },
          (err) => {
            running.delete(id);
            const failure:DispatchedVideoOutcome={shotId:id,requestId:"",status:"failed",error:err instanceof Error?err.message:"未完成"};
            completed.set(id,failure); outcomes.push(failure); pump();
          },
        );
      }
    };
    pump();
  });

  return outcomes;
}
