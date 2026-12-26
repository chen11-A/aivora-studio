export type BudgetSummaryView = {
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

export type CrashRecoveryItemView = {
  ledgerId: string;
  jobId: string | null;
  shotId: string | null;
  kind: "image" | "video" | "speech" | "music" | "bgm" | "text" | "visual_qc" | "spatial3d" | "lipsync" | "sts";
  action: CrashRecoveryActionView;
  remoteTaskId: string | null;
  inputSha256: string;
  reason: string;
};

export type ProjectBudgetOverview = {
  summary: BudgetSummaryView;
  recoveryItems: CrashRecoveryItemView[];
};

export type SetProjectBudgetCapInput = {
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
