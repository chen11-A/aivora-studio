import {
  checkManifest, digestJson, normalizeBasis, observationBasisDigest, recordObservation,
  type ObservationBasis, type ObservationManifest, type ObservationRecord, type ObservationResponse,
} from "../observations/contracts";
import type { ProjectSnapshot } from "./types";
import type { DispatchRecord } from "../providers";

export type ObservationReceipt = Pick<DispatchRecord, "request_id" | "target_revision" | "response_id" | "state" | "model" | "model_version">;
export interface VisionObservationVerification { receipt: ObservationReceipt; sourceStillVerified: boolean }

export interface StoredObservation {
  manifest: ObservationManifest;
  record: ObservationRecord;
}

interface ClipIdentity {
  takeId?: string; assetId: string; sourceInTick: number; sourceOutTick: number;
}
function videoClips<T>(snapshot: ProjectSnapshot<T>): ClipIdentity[] {
  const timeline = snapshot.timeline as unknown as { tracks?: { kind: string; clips: ClipIdentity[] }[] };
  return timeline?.tracks?.find((track) => track.kind === "video")?.clips ?? [];
}

export function currentObservationTargets<T>(snapshot: ProjectSnapshot<T>, basis: ObservationBasis): boolean {
  if (basis.revision !== snapshot.revision || basis.projectId !== snapshot.project.id) return false;
  for (const target of basis.targets) {
    const take = snapshot.production.takes.find((item) => item.id === target.takeId);
    const asset = snapshot.assets.find((item) => item.id === target.assetId);
    if (!take || !asset || take.shotId !== target.shotId || take.assetId !== target.assetId ||
        asset.sha256 !== target.sha256 || asset.byteLength !== target.byteLength || asset.kind !== "video" ||
        target.sourceInTick < take.sourceInTick || target.sourceOutTick > take.sourceOutTick ||
        (target.referenceDigest !== undefined && target.referenceDigest !== digestJson(take.referenceCandidateIds))) return false;
    const selected = snapshot.production.takeSelections.some((entry) => entry.shotId === take.shotId && entry.takeId === take.id);
    if ((target.role === "adopted" && !selected) || (target.role === "alternate" && selected)) return false;
  }
  if (basis.purpose === "seam") {
    const [left, right] = basis.targets;
    const clips = videoClips(snapshot);
    const matches = (clip: ClipIdentity | undefined, target: ObservationBasis["targets"][number] | undefined) =>
      Boolean(clip && target && clip.takeId === target.takeId && clip.assetId === target.assetId &&
        clip.sourceInTick === target.sourceInTick && clip.sourceOutTick === target.sourceOutTick);
    if (!clips.some((clip, index) => matches(clip, left) && matches(clips[index + 1], right))) return false;
  }
  return true;
}

/** Evidence metadata only, separate from editing history and adopted media. */
export function buildStoredObservation<T>(
  snapshot: ProjectSnapshot<T>, manifestValue: ObservationManifest,
  response: ObservationResponse, currentBasis: ObservationBasis, verification?: VisionObservationVerification,
): StoredObservation {
  const manifest = checkManifest(manifestValue);
  const current = normalizeBasis(currentBasis);
  if (manifest.basis.projectId !== snapshot.project.id || current.projectId !== snapshot.project.id ||
      current.revision !== snapshot.revision || manifest.basis.revision > snapshot.revision) {
    throw new Error("观察工程身份或当前修订不一致。");
  }
  const record = recordObservation(manifest, response, current);
  if (record.observer.kind === "vlm") {
    const receipt = verification?.receipt;
    const observer = record.observer;
    if (!receipt || !observer.requestId || !observer.approvedFrameIds ||
        receipt.request_id !== observer.requestId || receipt.target_revision !== manifest.basisDigest ||
        receipt.response_id !== observer.responseId || receipt.model !== observer.modelId ||
        receipt.model_version !== observer.modelVersion || !["candidate", "stale"].includes(receipt.state)) {
      throw new Error("模型观察缺少绑定本次请求的真实账本回执。");
    }
    if (receipt.state === "stale" || !verification?.sourceStillVerified) record.status = "stale";
  } else if (verification) throw new Error("人工观察不能绑定模型账本回执。");
  if (!currentObservationTargets(snapshot, current) || observationBasisDigest(current) !== manifest.basisDigest) record.status = "stale";
  return { manifest, record };
}

export function observationAtSnapshot<T>(snapshot: ProjectSnapshot<T>, stored: StoredObservation): StoredObservation {
  if (stored.record.status !== "current" || !currentObservationTargets(snapshot, stored.manifest.basis)) {
    return { manifest: stored.manifest, record: { ...stored.record, status: "stale" } };
  }
  return stored;
}
