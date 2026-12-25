export type InterruptedDirectorScene = {
  inputDigest: string;
  sceneLabel: string;
  modelLabel: string;
  createdAt: string;
  ledgerId: string | null;
  ledgerStatus: string | null;
  dispatched: boolean | null;
  reservedCents: number | null;
  quotedCents: number | null;
  settledCents: number | null;
  declaredCents: number | null;
  ledgerSnapshot: string | null;
  active: boolean;
};

export type ResolveInterruptedDirectorScene = {
  projectId: string;
  episodeId: string;
  inputDigest: string;
  expectedCreatedAt: string;
  providerReviewed: boolean;
  confirmedNoCharge: boolean;
  understandsRetryRisk: boolean;
  chargeOutcome: "no_charge" | "paid" | "unknown";
  confirmedAdditionalCharge: boolean;
  expectedLedgerSnapshot: string | null;
};
