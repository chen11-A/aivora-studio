/**
 * v3.3 spatial evidence kinds (R52/R54).
 * Evidence describes WHAT the spatial claim is based on. Only "strong" evidence can let a check pass;
 * simplified previews (depth/point-cloud) or unknown evidence downgrade to "需人工复核".
 */
export const SPATIAL_EVIDENCE_KINDS = ["photo", "depth_preview", "mesh", "real_generation", "unknown"] as const;
export type SpatialEvidenceKind = (typeof SPATIAL_EVIDENCE_KINDS)[number];

export const SPATIAL_EVIDENCE_LABELS: Record<SpatialEvidenceKind, string> = {
  photo: "实拍/参考照片",
  depth_preview: "深度/点云简化预览",
  mesh: "三维网格模型",
  real_generation: "实际生成画面",
  unknown: "未知（无证据）",
};

export function isSpatialEvidenceKind(value: unknown): value is SpatialEvidenceKind {
  return typeof value === "string" && (SPATIAL_EVIDENCE_KINDS as readonly string[]).includes(value);
}

/** Strong evidence = can support a "通过" verdict. Depth previews are simplified and never prove the generated picture. */
export function isStrongSpatialEvidence(kind: SpatialEvidenceKind | null | undefined): boolean {
  return kind === "photo" || kind === "mesh" || kind === "real_generation";
}

export type SpatialCheckStatus = "pass" | "warning" | "needs_review" | "exception";

export const SPATIAL_CHECK_STATUS_LABELS: Record<SpatialCheckStatus, string> = {
  pass: "通过",
  warning: "警告",
  needs_review: "需人工复核",
  exception: "有意例外",
};

export type SpatialCheckItem = {
  code: string;
  status: SpatialCheckStatus;
  /** Chinese, user-facing explanation (always present). */
  reason: string;
  shotId?: string;
  relationId?: string;
};

/** Downgrade a pass to needs_review when the underlying evidence is weak. */
export function gateByEvidence(item: SpatialCheckItem, evidence: SpatialEvidenceKind | null | undefined): SpatialCheckItem {
  if (item.status !== "pass" || isStrongSpatialEvidence(evidence)) return item;
  const label = SPATIAL_EVIDENCE_LABELS[evidence ?? "unknown"];
  return {
    ...item,
    status: "needs_review",
    reason: `${item.reason}；但证据仅为「${label}」，不能据此判定通过，需人工复核。`,
  };
}

export function worstSpatialStatus(items: ReadonlyArray<SpatialCheckItem>): SpatialCheckStatus {
  if (items.some((i) => i.status === "warning")) return "warning";
  if (items.some((i) => i.status === "needs_review")) return "needs_review";
  if (items.some((i) => i.status === "exception")) return "exception";
  return "pass";
}
