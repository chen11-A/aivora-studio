import type { TakeVisualSpecProvenance } from "./types/visual-spec";

export type VisualSpecAdvisoryStatus = "no_spec" | "matched" | "drifted" | "unknown";

export type TakeVisualSpecNotice = {
  status: VisualSpecAdvisoryStatus;
  /** Advisory hint only. Visual spec updates never invalidate or block existing takes. */
  notice: string | null;
  recordedDigest: string | null;
  currentDigest: string | null;
};

/**
 * Computes an advisory-only provenance notice comparing a take's recorded visual spec digest
 * against the currently active effective visual spec digest.
 * Never marks takes invalid, rejected, or blocked.
 */
export function evaluateTakeVisualSpecNotice(params: {
  currentDigest: string | null;
  currentLayerCount: number;
  provenance: TakeVisualSpecProvenance | null | undefined;
}): TakeVisualSpecNotice {
  const recordedDigest = params.provenance?.effectiveSpecDigest ?? null;
  if (params.currentLayerCount <= 0 || !params.currentDigest) {
    return {
      status: "no_spec",
      notice: null,
      recordedDigest,
      currentDigest: params.currentDigest,
    };
  }
  if (!recordedDigest) {
    return {
      status: "unknown",
      notice:
        "该已有素材生成时未记录生效视觉规范版本（已保留未作废）；本次按当前规范审阅，请按需人工复核差异。",
      recordedDigest: null,
      currentDigest: params.currentDigest,
    };
  }
  if (recordedDigest !== params.currentDigest) {
    return {
      status: "drifted",
      notice: `视觉规范已更新：该素材生成时摘要为 ${recordedDigest.slice(0, 12)}，当前生效摘要为 ${params.currentDigest.slice(0, 12)}（已有素材保持有效，请按需人工复核差异）。`,
      recordedDigest,
      currentDigest: params.currentDigest,
    };
  }
  return {
    status: "matched",
    notice: null,
    recordedDigest,
    currentDigest: params.currentDigest,
  };
}

/**
 * Convenience wrapper for visual review modules checking whether a take's generation spec
 * matches the current effective spec digest. Returns empty string when matched or no spec applies.
 */
export function visualSpecReviewNotice(
  currentDigest: string | null,
  currentLayerCount: number,
  provenance: TakeVisualSpecProvenance | null | undefined,
): string {
  return (
    evaluateTakeVisualSpecNotice({
      currentDigest,
      currentLayerCount,
      provenance,
    }).notice ?? ""
  );
}
