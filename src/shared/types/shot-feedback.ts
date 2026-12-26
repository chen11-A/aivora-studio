export type ShotFeedbackAnnotation = {
  id: string;
  kind: "rect" | "pin";
  /** Normalized horizontal coordinate in [0, 1] relative to frame width. */
  x: number;
  /** Normalized vertical coordinate in [0, 1] relative to frame height. */
  y: number;
  /** Normalized width in (0, 1] when kind === "rect". */
  w?: number;
  /** Normalized height in (0, 1] when kind === "rect". */
  h?: number;
  label: string;
};

export type ShotFeedbackStatus = "open" | "resolved";

export type ShotFeedbackInput = {
  projectId: string;
  shotId: string;
  text: string;
  episodeTimeSec: number | null;
  sourceTimeSec: number | null;
  expectedEpisodeDigest: string;
  expectedTakeId: string | null;
  annotations?: ShotFeedbackAnnotation[];
};

export type ShotFeedback = ShotFeedbackInput & {
  id: string;
  episodeId: string;
  takeId: string | null;
  mediaSha256: string | null;
  previousShotId: string | null;
  nextShotId: string | null;
  episodeDigest: string;
  status?: ShotFeedbackStatus;
  createdAt: string;
};
