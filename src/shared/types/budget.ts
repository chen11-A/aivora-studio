export type BudgetSummaryView = {
  creditsOnly?: boolean;
  fundingChangedAt?: string | null;
  projectId: string;
  maxBudgetCents: number;
  settledCents: number;
  estimatedSettledCents: number;
  reservedCents: number;
  unknownHoldCents: number;
  unknownHoldCount: number;
  remainingCents: number | null;
  hardFreeze?: boolean;
};

export type CrashRecoveryActionView =
  | "skip_already_done"
  | "get_only_query"
  | "blocked_pending_verification"
  | "resumable_if_zero_drift";

export type MediaChargePreview = {
  snapshot: string;
  kind: "image" | "video";
  providerLabel: string;
  modelId: string;
  connectionTag: string;
  createdAt: string;
  reservedCents: number;
};

export type ConfirmMediaCharge = {
  projectId: string;
  ledgerId: string;
  snapshot: string;
  declaredCents: number;
  statementDate: string;
  providerReviewed: boolean;
  understandsRisk: boolean;
};

export type CrashRecoveryItemView = {
  mediaReview?: MediaChargePreview;
  ledgerId: string;
  jobId: string | null;
  shotId: string | null;
  kind: "image" | "video" | "speech" | "music" | "bgm" | "text" | "visual_qc" | "spatial3d" | "lipsync" | "sts";
  action: CrashRecoveryActionView;
  remoteTaskId: string | null;
  inputSha256: string;
  reason: string;
};

/** Visible only on explicit request. No prompts, connection labels, keys or remote request IDs. */
export type ProductionDispatch = {
  modelGroup?: string; inputMode?: string;
  at: string;
  channel: string;
  kind: string;
  membership: boolean;
  shotId: string | null;
  jobId: string | null;
  outcome: "returned" | "failed" | "cancelled" | "pending";
  cents: number | null;
  estimate: number | null;
};

export type ProjectBudgetOverview = {
  production?: ProductionDispatch[];
  summary: BudgetSummaryView;
  recoveryItems: CrashRecoveryItemView[];
};

export type SetProjectBudgetCapInput = {
  fundingChange?: { creditsOnly: boolean; expectedAt: string | null };
  freezeOnly?: boolean;
  projectId: string;
  maxBudgetCents: number;
  hardFreeze?: boolean;
};

export type ShotFunnelTier = {
  tier: "S" | "A" | "B";
  count: number;
  estimatedCents: number;
  label: string;
};

export type EpisodeFinOpsSandbox = {
  projectId: string;
  episodeId: string;
  totalShots: number;
  tiers: ShotFunnelTier[];
  estimatedLowCents: number;
  estimatedMidCents: number;
  estimatedHighCents: number;
  maxBudgetCents: number;
  hardFreeze: boolean;
  remainingCents: number | null;
  overBudget: boolean;
};

export type ResumePlannedLedgerInput = {
  projectId: string;
  ledgerId: string;
};

export type ResumePlannedLedgerResult = {
  ok: boolean;
  action: "resumed" | "skipped" | "blocked_drift" | "blocked_unknown";
  message: string;
};
