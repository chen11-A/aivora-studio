// Local creative notes only. Never a dispatch, export, or billing credential.
export type CreativeScope =
  | { projectId: string; actorId: string }
  | { projectId: string; episodeId: string; shotId?: string; throughShotId?: string };

export type CreativeTopic = "voice" | "script" | "style" | "sample" | "budget" | "final";

export type CreativeResponse = "returned" | "paused";
export type SampleCoverage = {
  risks: string[];
  shotIds: string[];
  revision: number;
  status: CreativeDecision["status"];
  basis: string;
  summary: string;
  note?: string;
};
export type CreativeDependency = {
  shotId: string;
  title: string;
  basis: string;
  references: string[];
  locked: boolean;
  changed?: boolean;
};

export type CreativeDecision = {
  topic: CreativeTopic;
  summary: string;
  basis: string;
  sampleShotId?: string;
  sampleShotIds?: string[];
  coverage?: SampleCoverage[];
  responses?: { revision: number; summary: string; response: CreativeResponse; note?: string; savedAt: string }[];
  dependencies?: CreativeDependency[];
  removedShotIds?: string[];
  blocked?: string;
  revision: number;
  status: "pending" | "accepted" | "changed" | "withdrawn" | CreativeResponse;
  previous?: { summary: string; basis: string; savedAt: string; note?: string; response?: CreativeResponse };
};

export type CreativeChange = {
  scope: CreativeScope;
  topic: CreativeTopic;
  expectedRevision: number;
  expectedBasis: string;
  accept: boolean;
  response?: CreativeResponse;
  note?: string;
};
