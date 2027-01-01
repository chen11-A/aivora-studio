import { dispatchWriter } from "./writer-gateway";
import { withCloudDecision } from "./single-cloud-review";
import { reviewCloud } from "./cloud-review";
import { prepareBatchReview } from "../production/batch-review";
import { join } from "node:path";
import type { MediaTools } from "../media";
import { fingerprint } from "../media/process";
import type { EvidenceApproval } from "../observations";
import type { RuntimeStore } from "../providers";
import { dispatchCloudCharacterVoice, dispatchCloudSpeechAlignment } from "./cloud-audio-gateway";
import { dispatchCloudDirectorProposal, dispatchCloudReferenceImage, type CloudGatewayContext } from "./cloud-gateway";
import {
  dispatchCloudShotVideo,
  dispatchCloudVideoBatch,

} from "./cloud-video-gateway";
import { reviewDesktopVision } from "./cloud-vision-gateway";
import type { VisionApprovalSession } from "./vision-review";
import type { BatchReview, DesktopRequest, SingleCloudRequest, SingleCloudResponse, Snapshot, VisionResponse, WorkerRequest, WorkerResponse } from "./contracts";
import type { ProviderSettingsStore } from "./provider-settings";

export type CloudDesktopRequest = Extract<
  DesktopRequest,
  {
    kind:
      | "cloudWriter"
      | "cloudDirector"
      | "cloudImage"
      | "cloudVideo"
      | "cloudVoice"
      | "cloudSpeechAlign"
      | "confirmCloud"
      | "cancelCloud"
      | "cloudVision"
      | "prepareBatch"
      | "authorizeBatch";
  }
>;

export function isCloudDesktopRequest(request: { kind: string }): request is CloudDesktopRequest {
  return [
    "cloudWriter",
    "cloudDirector",
    "cloudImage",
    "cloudVideo",
    "cloudVoice",
    "cloudSpeechAlign",
    "confirmCloud",
    "cancelCloud",
    "cloudVision",
    "prepareBatch",
    "authorizeBatch",
  ].includes(request.kind);
}

export interface MainCloudHost {
  readonly instanceKey?: string;
  readonly currentInstance?: () => string;
  readonly ownsRequest?: (id:string) => boolean;
  readonly sessionEpoch?: number;
  readonly runtimeStore: RuntimeStore;
  readonly providers: ProviderSettingsStore;
  readonly stagingRoot: string;
  readonly mediaTools: () => MediaTools;
  readonly send: (request: WorkerRequest) => Promise<WorkerResponse>;
  readonly getPendingBatch: () => BatchReview | undefined;
  readonly setPendingBatch: (review: BatchReview | undefined) => void;
  readonly setActiveController: (ctrl: AbortController | undefined) => void;
  readonly vision: VisionApprovalSession;
}

function resolveSnapshotAsset(projectDir: string, snapshot: Snapshot, assetId: string): string {
  const asset = snapshot.assets.find((a) => a.id === assetId);
  if (!asset) throw new Error("工程素材引用不存在。");
  return join(projectDir, asset.relativePath);
}

async function currentProjectSnapshot(
  send: (request: WorkerRequest) => Promise<WorkerResponse>,
  expectedProjectId: string,
  expectedRevision: number,
): Promise<Extract<WorkerResponse, { kind: "project" }>> {
  const current = await send({ kind: "snapshot" });
  if (current.kind !== "project" || current.snapshot.project.id !== expectedProjectId || current.snapshot.revision !== expectedRevision) {
    throw new Error("工程状态已变化，请刷新后再执行云端派发。");
  }
  return current;
}

async function executeSingleCloudRequest(
  request: SingleCloudRequest,
  host: MainCloudHost,
  ctx: CloudGatewayContext,
  current: Extract<WorkerResponse, {kind:"project"}>,
): Promise<WorkerResponse> {
  switch (request.kind) {
    case "cloudWriter":
      await dispatchWriter(ctx,current.snapshot,request);
      return current;
    case "cloudDirector": {
      await dispatchCloudDirectorProposal(ctx, current.snapshot, {
        targetSeconds: request.targetSeconds,
        maximumShotSeconds: request.maximumShotSeconds,
      });
      return current;
    }
    case "cloudImage": {
      await dispatchCloudReferenceImage(ctx, current.snapshot, {
        entityId: request.entityId,
        role: request.role,
        variantId: request.variantId,
        visualDirection: request.visualDirection,
      });
      return current;
    }
    case "cloudVideo": {
      if (request.reshootMode !== undefined && !["seam-bridge","tail-extend","shot-endpoints","local-comfy-control"].includes(request.reshootMode))
        throw Error("重拍模式不受支持，请重新选择。");
      if (current.snapshot.production.takeSelections.some(s=>s.shotId===request.shotId && s.locked))
        throw Error("当前镜头已锁定，请先解除锁定再生成。");
      const ctrl = new AbortController();
      host.setActiveController(ctrl);
      try {
        const outcome = await dispatchCloudShotVideo(
          ctx,
          current.snapshot,
          (id) => resolveSnapshotAsset(current.directory, current.snapshot, id),
          host.mediaTools(),
          request.shotId,
          {
            reshootMode: request.reshootMode,
            splitAtFrame: request.splitAtFrame,
            nextShotId: request.nextShotId,
            instruction: request.instruction,
            signal: ctrl.signal,
          },
        );
        if (outcome.status === "failed") {
          const hint = outcome.failureCategory ? `【${outcome.failureCategory.label}】${outcome.failureCategory.remediation}` : "";
          throw new Error(`${outcome.error ?? "云端视频生成未完成"}${hint ? ` ${hint}` : ""}`);
        }
        const latest = await host.send({ kind: "snapshot" });
        return latest.kind === "project" ? latest : current;
      } finally {
        host.setActiveController(undefined);
      }
    }
    case "cloudVoice": {
      await dispatchCloudCharacterVoice(ctx, current.snapshot, {
        shotId: request.shotId,
        beatId: request.beatId,
        ...(request.subtitle ? { subtitle: request.subtitle } : {}),
      }, {
        voice: request.voice,
        style: request.style,
      });
      return current;
    }
    case "cloudSpeechAlign": {
      await dispatchCloudSpeechAlignment(
        ctx,
        current.snapshot,
        (id) => resolveSnapshotAsset(current.directory, current.snapshot, id),
        host.mediaTools(),
        {
          lineId: request.lineId,
          language: request.language,
          audioClipId: request.audioClipId,
        },
        { diarization: request.diarization },
      );
      return current;
    }
  }
}

export async function executeMainCloudRequest(
  request: CloudDesktopRequest,
  host: MainCloudHost,
): Promise<WorkerResponse | VisionResponse | SingleCloudResponse> {
  const ctx = {
    assertCurrent: async () => { await currentProjectSnapshot(host.send,request.projectId,request.revision); },
    runtimeStore: host.runtimeStore,
    providerSettings: host.providers,
    stagingRoot: host.stagingRoot,
  };

  switch (request.kind) {
    case "cloudWriter": case "cloudDirector": case "cloudImage": case "cloudVideo": case "cloudVoice": case "cloudSpeechAlign":
    case "confirmCloud": case "cancelCloud":
      return withCloudDecision(host, request,
        draft => currentProjectSnapshot(host.send,draft.projectId,draft.revision),
        (draft,single,current) => executeSingleCloudRequest(draft,host,{...ctx,single},current));
    case "cloudVision": {
      if (request.phase === "cancel") {
        host.vision.cancel(request.digest);
        return { kind: "cancelled" };
      }
      const ticket = host.vision.begin(request, Date.now());
      const sheet = request.useContactSheet === true;
      if ((sheet && request.frameIds !== undefined) ||
          (!sheet && (request.useContactSheet !== undefined && request.useContactSheet !== false ||
            !Array.isArray(request.frameIds) || !request.frameIds.length)))
        throw Error("请明确选择接触表或具体实际帧，不能混选。");
      const current = await currentProjectSnapshot(host.send, request.projectId, request.revision);
      const session = await host.send({
        kind: "observationSession",
        projectId: request.projectId,
        observationId: request.observationId,
      });
      if (session.kind !== "observationSession") {
        throw new Error("无法读取当前观察证据会话。");
      }
      const approval: EvidenceApproval = {
        projectId: session.manifest.basis.projectId,
        basisDigest: session.manifest.basisDigest,
        evidenceDigest: session.manifest.evidenceDigest,
        selection: sheet
          ? { kind: "sheet" }
          : { kind: "frames", frameIds: request.frameIds!.slice() },
      };
      const verifySources = async () => {
        for (const target of session.manifest.basis.targets) {
          const file = await fingerprint(resolveSnapshotAsset(current.directory, current.snapshot, target.assetId));
          if (file.sha256 !== target.sha256 || file.byteLength !== target.byteLength)
            throw Error("观察原片已变化，请重新观察。");
        }
      };
      const response = await reviewDesktopVision(ctx, current.snapshot, session.directory, session.manifest, approval,
        session.existing, { request, ticket, verifySources, owns: host.ownsRequest });
      if ("kind" in response) return response;
      const latest = await host.send({ kind: "snapshot" });
      if (latest.kind !== "project" || latest.snapshot.project.id !== request.projectId)
        throw Error("审片回执已保存，请重开原工程核对，不要重发。");
      return latest;
    }
    case "prepareBatch": {
      host.setPendingBatch(undefined);
      const current = await currentProjectSnapshot(host.send, request.projectId, request.revision);
      const base = prepareBatchReview(current.snapshot,request.shotIds);
      const enriched = await reviewCloud(ctx,current.snapshot,base,
        id=>resolveSnapshotAsset(current.directory,current.snapshot,id),host.mediaTools())
        .catch((error:unknown)=>({...base,canDispatch:false,reason:error instanceof Error?error.message:"无法核验"}));
      await ctx.assertCurrent();
      host.setPendingBatch(enriched);
      return { kind: "batchReview", review: enriched };
    }
    case "authorizeBatch": {
      const current = await currentProjectSnapshot(host.send, request.projectId, request.revision);
      const review = host.getPendingBatch();
      if (!review || !review.canDispatch || review.projectId !== request.projectId || review.revision !== request.revision || review.digest !== request.digest) {
        throw new Error(review?.reason ? `${review.reason}（禁止派发）` : "赠金-only 资金与模型能力未验证，禁止派发；未创建远程任务。");
      }
      host.setPendingBatch(undefined);
      if (!review.nonce || !review.expiresAt || Date.now()>=review.expiresAt ||
          (review.sampleDigest && request.sampleDigest !== review.sampleDigest)) throw Error("批准已过期或尚未认可同段样片。");
      const fresh = await reviewCloud(ctx,current.snapshot,prepareBatchReview(current.snapshot,review.jobs.map(j=>j.shotId)),
        id=>resolveSnapshotAsset(current.directory,current.snapshot,id),host.mediaTools(),review.nonce,review.expiresAt);
      if (!fresh.canDispatch || fresh.digest!==review.digest) throw Error("批次依据或实际请求已变化，请重新核对。");
      if (fresh.paid && (!Number.isSafeInteger(request.paidLimitMicrosUsd) ||
          request.paidLimitMicrosUsd! < fresh.estimatedCeilingMicrosUsd!)) throw Error("缺本笔实付上限或报价超限。");
      const ctrl = new AbortController();
      host.setActiveController(ctrl);
      try {
        const results = await dispatchCloudVideoBatch(
          ctx,
          current.snapshot,
          (id) => resolveSnapshotAsset(current.directory, current.snapshot, id),
          host.mediaTools(),
          review.jobs.map((j) => j.shotId),
          { signal: ctrl.signal, review: fresh },
        );
        const failure=results.find(r=>r.status==="failed");
        if(failure) throw Error(failure.error ?? "批次部分失败，请核对账本，未自动重发。");
        const latest = await host.send({ kind: "snapshot" });
        return latest.kind === "project" ? latest : current;
      } finally {
        host.setActiveController(undefined);
      }
    }
  }
}
