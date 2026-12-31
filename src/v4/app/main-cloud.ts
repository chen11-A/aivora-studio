import { join } from "node:path";
import type { MediaTools } from "../media";
import type { EvidenceApproval } from "../observations";
import type { RuntimeStore } from "../providers";
import { dispatchCloudCharacterVoice, dispatchCloudSpeechAlignment } from "./cloud-audio-gateway";
import { dispatchCloudDirectorProposal, dispatchCloudReferenceImage } from "./cloud-gateway";
import {
  dispatchCloudShotVideo,
  dispatchCloudVideoBatch,
  inspectBatchDispatchEligibility,
} from "./cloud-video-gateway";
import { dispatchCloudVisionObservation } from "./cloud-vision-gateway";
import type { BatchReview, DesktopRequest, Snapshot, WorkerRequest, WorkerResponse } from "./contracts";
import type { ProviderSettingsStore } from "./provider-settings";

export type CloudDesktopRequest = Extract<
  DesktopRequest,
  {
    kind:
      | "cloudDirector"
      | "cloudImage"
      | "cloudVideo"
      | "cloudVoice"
      | "cloudSpeechAlign"
      | "cloudVision"
      | "prepareBatch"
      | "authorizeBatch";
  }
>;

export function isCloudDesktopRequest(request: { kind: string }): request is CloudDesktopRequest {
  return [
    "cloudDirector",
    "cloudImage",
    "cloudVideo",
    "cloudVoice",
    "cloudSpeechAlign",
    "cloudVision",
    "prepareBatch",
    "authorizeBatch",
  ].includes(request.kind);
}

export interface MainCloudHost {
  readonly runtimeStore: RuntimeStore;
  readonly providers: ProviderSettingsStore;
  readonly stagingRoot: string;
  readonly mediaTools: () => MediaTools;
  readonly send: (request: WorkerRequest) => Promise<WorkerResponse>;
  readonly getPendingBatch: () => BatchReview | undefined;
  readonly setPendingBatch: (review: BatchReview | undefined) => void;
  readonly setActiveController: (ctrl: AbortController | undefined) => void;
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

export async function executeMainCloudRequest(
  request: CloudDesktopRequest,
  host: MainCloudHost,
): Promise<WorkerResponse> {
  const ctx = {
    runtimeStore: host.runtimeStore,
    providerSettings: host.providers,
    stagingRoot: host.stagingRoot,
  };

  switch (request.kind) {
    case "cloudDirector": {
      const current = await currentProjectSnapshot(host.send, request.projectId, request.revision);
      await dispatchCloudDirectorProposal(ctx, current.snapshot, {
        targetSeconds: request.targetSeconds,
        maximumShotSeconds: request.maximumShotSeconds,
      });
      return current;
    }
    case "cloudImage": {
      const current = await currentProjectSnapshot(host.send, request.projectId, request.revision);
      await dispatchCloudReferenceImage(ctx, current.snapshot, {
        entityId: request.entityId,
        role: request.role,
        variantId: request.variantId,
        visualDirection: request.visualDirection,
      });
      return current;
    }
    case "cloudVideo": {
      const current = await currentProjectSnapshot(host.send, request.projectId, request.revision);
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
      const current = await currentProjectSnapshot(host.send, request.projectId, request.revision);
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
      const current = await currentProjectSnapshot(host.send, request.projectId, request.revision);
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
    case "cloudVision": {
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
        selection: request.useContactSheet
          ? { kind: "sheet" }
          : { kind: "frames", frameIds: request.frameIds?.length ? request.frameIds : session.manifest.frames.map((f) => f.id) },
      };
      await dispatchCloudVisionObservation(ctx, current.snapshot, session.directory, session.manifest, approval, session.existing);
      return current;
    }
    case "prepareBatch": {
      const base = await host.send(request);
      if (base.kind !== "batchReview") return base;
      const current = await currentProjectSnapshot(host.send, request.projectId, request.revision);
      const enriched = inspectBatchDispatchEligibility(ctx, current.snapshot, base.review);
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
      const ctrl = new AbortController();
      host.setActiveController(ctrl);
      try {
        await dispatchCloudVideoBatch(
          ctx,
          current.snapshot,
          (id) => resolveSnapshotAsset(current.directory, current.snapshot, id),
          host.mediaTools(),
          review.jobs.map((j) => j.shotId),
          { signal: ctrl.signal },
        );
        const latest = await host.send({ kind: "snapshot" });
        return latest.kind === "project" ? latest : current;
      } finally {
        host.setActiveController(undefined);
      }
    }
  }
}
