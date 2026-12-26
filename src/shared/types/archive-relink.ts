export type ArchiveProblem = {
  path: string;
  kind: "missing" | "mismatch" | "unverified" | "unreadable";
  expected?: string;
  impacted: Array<{ episode: string; shots: string[] }>;
  basis: string;
};
export type ArchiveRelink = { projectId: string; repair?: { path: string; basis: string } };
export type ArchiveRelinkResult = { issues: ArchiveProblem[]; message: string };
