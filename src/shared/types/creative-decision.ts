// Local creative notes only. Never a dispatch, export, or billing credential.
export type CreativeScope =
  | { projectId: string; actorId: string }
  | { projectId: string; episodeId: string; shotId?: string };

export type CreativeTopic = "voice" | "script" | "style" | "sample" | "budget" | "final";

export type CreativeDecision = {
  topic: CreativeTopic;
  summary: string;
  basis: string;
  sampleShotId?: string;
  blocked?: string;
  revision: number;
  status: "pending" | "accepted" | "changed" | "withdrawn";
  previous?: { summary: string; basis: string; savedAt: string };
};

export type CreativeChange = {
  scope: CreativeScope;
  topic: CreativeTopic;
  expectedRevision: number;
  expectedBasis: string;
  accept: boolean;
};
