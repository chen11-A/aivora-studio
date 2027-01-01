import type { ProjectAsset, ProjectRepository } from "../core";
import type { VisionObservationVerification } from "../core/observation-state";
import type { SpeechEvidenceBinding, SpeechLedgerReceipt } from "../core/speech-state";
import type { GeneratedVoiceRecord } from "../core/voice-candidate";
import { currentAssetCandidates, currentDirectorProposal, type AssetCandidate, type DirectorProposal, type FilmOutline } from "../film";
import { importMedia, type MediaTools } from "../media";
import type { ObservationBasis, ObservationManifest, ObservationResponse } from "../observations/contracts";
import type { ShotBasis, ShotTake } from "../production/types";
import type { DispatchRecord, UnclaimedReceipt } from "../providers";
import type { TranscriptionResult } from "../speech-align/adapter";
import type { TimelineDocument } from "../timeline";

type Repo = ProjectRepository<TimelineDocument>;

export type StagedReceiptPayload =
  | { kind: "writer-entry"; entry: import("../story/writer-session").WriterEntry }
  | { kind: "director-proposal"; proposal: DirectorProposal }
  | { kind: "director-outline"; outline: FilmOutline }
  | { kind: "image-candidate"; entityId: string; role: string; variantId?: string; scriptRevision: string; outlineId: string }
  | { kind: "video-candidate"; jobId: string; basis: ShotBasis }
  | {
      kind: "voice-candidate";
      binding: GeneratedVoiceRecord["binding"];
      model: string;
      voice: string;
      style: string;
      sampleRate: 24000;
      sampleCount: number;
      responseId: string;
      ledgerReceipt: Pick<DispatchRecord, "request_id" | "response_id" | "target_revision" | "state" | "model" | "model_version">;
    }
  | { kind: "speech-evidence"; binding: SpeechEvidenceBinding; transcription: TranscriptionResult; ledgerReceipt: SpeechLedgerReceipt }
  | { kind: "vision-observation"; manifest: ObservationManifest; response: ObservationResponse; current: ObservationBasis; verification?: VisionObservationVerification };

/**
 * Idempotently replays staged `unclaimed_receipts` from global `runtime.v4.sqlite` into a target
 * open `ProjectRepository` (`project.v4.sqlite` + CAS `media/<sha256>`).
 * Never overwrites adopted/locked user choices or newer script revisions.
 */
export async function ingestProjectReceipts(
  repo: Repo,
  receipts: readonly UnclaimedReceipt[],
  tools: MediaTools,
): Promise<string[]> {
  const seenRequests = new Map<string,string>();
  for (const item of receipts) {
    const previous = seenRequests.get(item.requestId);
    if (previous && previous !== item.receiptId) throw Error("同一请求出现不同回执，需人工核对。");
    seenRequests.set(item.requestId,item.receiptId);
  }
  const claimedIds: string[] = [];
  for (const receipt of receipts) {
    if (claimedIds.includes(receipt.receiptId)) continue;
    const initial = repo.snapshot();
    if (receipt.projectId !== initial.project.id) continue;
    const payload = JSON.parse(receipt.payloadJson) as StagedReceiptPayload;

    if (payload.kind === "writer-entry") {
      const {entry}=payload;
      if (receipt.requestId!==entry.requestId || receipt.task!=="director" || receipt.targetId!=="writer:"+entry.result.round)
        throw Error("编剧单号与入库回执不符。");
      if(!initial.film.writers?.entries.some(e=>e.requestId===entry.requestId)){
        if(initial.film.scriptRevision!==entry.sourceId ||
           (initial.production.activeEpisodeId??initial.episodes[0]?.id)!==entry.episodeId)continue;
        repo.execute({expectedRevision:initial.revision,operationId:"receipt:"+receipt.receiptId+":writer",
          command:{type:"recordWriterResult",entry}});
      }
      claimedIds.push(receipt.receiptId);
      continue;
    }
    if (payload.kind === "director-proposal") {
      const { proposal } = payload;
      const snap = repo.snapshot();
      if (!snap.film.proposals.some((item) => item.id === proposal.id) &&
          snap.film.outline?.id === proposal.outlineId &&
          snap.film.scriptRevision === proposal.scriptRevision) {
        repo.execute({
          expectedRevision: snap.revision,
          operationId: `receipt:${receipt.receiptId}:director-proposal`,
          command: { type: "addDirectorProposal", proposal },
        });
      }
      claimedIds.push(receipt.receiptId);
      continue;
    }

    if (payload.kind === "director-outline") {
      const { outline } = payload;
      const snap = repo.snapshot();
      if (!snap.film.outline && snap.film.scriptRevision === outline.scriptRevision) {
        repo.execute({
          expectedRevision: snap.revision,
          operationId: `receipt:${receipt.receiptId}:director-outline`,
          command: { type: "setFilmOutline", outline },
        });
      }
      claimedIds.push(receipt.receiptId);
      continue;
    }

    if (payload.kind === "image-candidate") {
      if (!receipt.mediaPath || !receipt.mediaSha256) {
        throw new Error(`回执 ${receipt.receiptId} 缺少已校验图像文件路径。`);
      }
      const imported = await importMedia(receipt.mediaPath, repo.projectDir, tools);
      if (imported.kind !== "image" || imported.sha256 !== receipt.mediaSha256) {
        throw new Error("回执图像导入摘要错配。");
      }
      const assetId = `asset:${receipt.requestId}`;
      const candidateId = `candidate:${receipt.requestId}`;
      const asset: ProjectAsset = {
        id: assetId,
        kind: "image",
        name: imported.name,
        relativePath: imported.relativePath,
        sha256: imported.sha256,
        byteLength: imported.byteLength,
      };
      const snap = repo.snapshot();
      if (!snap.film.candidates.some((item) => item.id === candidateId)) {
        if (snap.film.outline?.id === payload.outlineId && snap.film.scriptRevision === payload.scriptRevision &&
            snap.film.outline.entities.some((entity) => entity.id === payload.entityId)) {
          const candidate: AssetCandidate = {
            id: candidateId,
            entityId: payload.entityId,
            assetId,
            scriptRevision: payload.scriptRevision,
            outlineId: payload.outlineId,
            role: payload.role,
            ...(payload.variantId ? { variantId: payload.variantId } : {}),
          };
          repo.execute({
            expectedRevision: snap.revision,
            operationId: `receipt:${receipt.receiptId}:image-candidate`,
            command: { type: "addImportedAssetCandidate", asset, candidate },
          });
        } else if (!snap.assets.some((item) => item.id === assetId)) {
          repo.execute({
            expectedRevision: snap.revision,
            operationId: `receipt:${receipt.receiptId}:image-stale-asset`,
            command: { type: "addAsset", asset },
          });
        }
      }
      claimedIds.push(receipt.receiptId);
      continue;
    }

    if (payload.kind === "video-candidate") {
      if (!receipt.mediaPath || !receipt.mediaSha256) {
        throw new Error(`回执 ${receipt.receiptId} 缺少已校验视频文件路径。`);
      }
      const imported = await importMedia(receipt.mediaPath, repo.projectDir, tools);
      if (imported.kind !== "video" || imported.sha256 !== receipt.mediaSha256 || !imported.durationTick) {
        throw new Error("回执视频导入摘要或时长错配。");
      }
      const assetId = `asset:${receipt.requestId}`;
      const takeId = `take:${receipt.requestId}`;
      const asset: ProjectAsset = {
        id: assetId,
        kind: "video",
        name: imported.name,
        relativePath: imported.relativePath,
        sha256: imported.sha256,
        byteLength: imported.byteLength,
        durationTick: imported.durationTick,
      };
      let snap = repo.snapshot();
      const existingJob = snap.production.jobs.find((job) => job.id === payload.jobId);
      if (existingJob?.status === "succeeded") {
        claimedIds.push(receipt.receiptId);
        continue;
      }
      const proposal = currentDirectorProposal(snap.film);
      const selectedRefs = new Set(currentAssetCandidates(snap.film).map((item) => item.id));
      const basisStillCurrent = Boolean(
        proposal &&
        proposal.id === payload.basis.proposalId &&
        proposal.outlineId === payload.basis.outlineId &&
        proposal.scriptRevision === payload.basis.scriptRevision &&
        proposal.shots.some((shot) => shot.id === payload.basis.shotId) &&
        payload.basis.referenceCandidateIds.every((id) => selectedRefs.has(id)),
      );
      if (!existingJob && basisStillCurrent &&
          !snap.production.takeSelections.some((sel) => sel.shotId === payload.basis.shotId && sel.locked)) {
        snap = repo.execute({
          expectedRevision: snap.revision,
          operationId: `receipt:${receipt.receiptId}:queue`,
          command: { type: "queueShotJobs", jobs: [{ id: payload.jobId, ...payload.basis }] },
        });
        snap = repo.execute({
          expectedRevision: snap.revision,
          operationId: `receipt:${receipt.receiptId}:run`,
          command: { type: "markShotJobRunning", jobId: payload.jobId, providerReceiptId: receipt.requestId },
        });
      }
      const refreshedJob = snap.production.jobs.find((job) => job.id === payload.jobId);
      if (refreshedJob && ["running", "unknown", "queued"].includes(refreshedJob.status)) {
        if (refreshedJob.status === "queued") {
          snap = repo.execute({
            expectedRevision: snap.revision,
            operationId: `receipt:${receipt.receiptId}:run-existing`,
            command: { type: "markShotJobRunning", jobId: payload.jobId, providerReceiptId: receipt.requestId },
          });
        }
        const take: ShotTake = {
          ...payload.basis,
          id: takeId,
          assetId,
          sourceInTick: 0,
          sourceOutTick: imported.durationTick,
          ...(!basisStillCurrent ? { staleReason: "远端回片到达时剧本、导演计划或参考版本已更新。" } : {}),
        };
        repo.execute({
          expectedRevision: snap.revision,
          operationId: `receipt:${receipt.receiptId}:finish`,
          command: {
            type: "finishShotJob",
            jobId: payload.jobId,
            outcome: "succeeded",
            providerReceiptId: receipt.requestId,
            take,
            asset,
          },
        });
      } else if (!snap.assets.some((item) => item.id === assetId)) {
        repo.execute({
          expectedRevision: snap.revision,
          operationId: `receipt:${receipt.receiptId}:video-stale-asset`,
          command: { type: "addAsset", asset },
        });
      }
      claimedIds.push(receipt.receiptId);
      continue;
    }

    if (payload.kind === "voice-candidate") {
      if (!receipt.mediaPath || !receipt.mediaSha256) {
        throw new Error(`回执 ${receipt.receiptId} 缺少已校验配音文件路径。`);
      }
      const imported = await importMedia(receipt.mediaPath, repo.projectDir, tools);
      if (imported.kind !== "audio" || imported.sha256 !== receipt.mediaSha256 || !imported.durationTick) {
        throw new Error("回执配音导入摘要或时长错配。");
      }
      const asset: ProjectAsset = {
        id: `asset:${receipt.requestId}`,
        kind: "audio",
        name: imported.name,
        relativePath: imported.relativePath,
        sha256: imported.sha256,
        byteLength: imported.byteLength,
        durationTick: imported.durationTick,
      };
      const record: GeneratedVoiceRecord = {
        requestId: receipt.requestId,
        responseId: payload.responseId,
        model: payload.model,
        voice: payload.voice,
        style: payload.style,
        binding: payload.binding,
        asset,
        sampleRate: payload.sampleRate,
        sampleCount: payload.sampleCount,
        disclosure: "AI-generated",
      };
      repo.saveGeneratedVoiceCandidate(record, payload.ledgerReceipt);
      claimedIds.push(receipt.receiptId);
      continue;
    }

    if (payload.kind === "speech-evidence") {
      repo.saveSpeechEvidence(payload.binding, payload.transcription, payload.ledgerReceipt);
      claimedIds.push(receipt.receiptId);
      continue;
    }

    if (payload.kind === "vision-observation") {
      const liveRevision = repo.snapshot().revision;
      repo.saveObservation(payload.manifest, payload.response, { ...payload.current, revision: liveRevision }, payload.verification);
      claimedIds.push(receipt.receiptId);
      continue;
    }
  }
  return claimedIds;
}

