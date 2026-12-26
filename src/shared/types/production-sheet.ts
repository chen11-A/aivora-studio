import type { VideoPlanMode } from "./domain";

export type ProductionRow = {
  shotId: string;
  title: string;
  locked: boolean;
  mode: VideoPlanMode;
  state: "locked" | "reuse" | "local" | "blocked" | "available";
  reason: string;
  method: string;
  alternative: string;
  audio: string;
  source: string;
  executor: string;
  dependencies: string[];
  estimatedCents?: number;
};

export type ProductionSheet = {
  direction: string;
  remainingCents: number | null;
  frozen: boolean;
  rows: ProductionRow[];
};
