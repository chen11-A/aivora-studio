export type UnknownTextLedgerReview = {
  ledgerId: string;
  snapshot: string;
  inputSha256: string;
  providerLabel: string;
  modelId: string;
  note: string;
  createdAt: string;
  reservedCents: number;
  remoteTaskId: string | null;
  membership?: boolean;
  maskedEdit?: boolean;
  active: boolean;
  unavailableReason: string | null;
};

export type ConfirmUnknownTextLedgerReview = {
  projectId: string;
  ledgerId: string;
  snapshot: string;
  declaredCents: number;
  evidenceNote: string;
  providerReviewed: boolean;
  amountDeclared: boolean;
  understandsRetryRisk: boolean;
};
