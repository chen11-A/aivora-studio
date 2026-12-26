import type { VideoPlanMode } from "./domain";

export type ProductionRow = {
  performance?: {fixed:string[]; choices:string[]; gaps:string[]; sources:string[]; questions:string[]};
  director?: {
    path: "locked" | "reuse" | "local" | "review" | "generate" | "import";
    target?: VideoPlanMode;
    shotUpdatedAt: string;
    triggers: string[];
    conflicts: string[];
    uncovered: string[];
    spatial: string;
    method: string;
    alternative: string;
    order: boolean;
  };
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
  returns?: ReturnType<typeof import("../director-sample").returnedRanges>;
  sample?: { shotId: string; context: string[]; risks: string[]; uncovered: string[];
    order: boolean; reason: string; estimatedCents?: number };
  direction: string;
  remainingCents: number | null;
  frozen: boolean;
  rows: ProductionRow[];
};
