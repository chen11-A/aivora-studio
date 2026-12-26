export type ShotFrameRequest = {
  projectId: string;
  shotId: string;
  snapshot: string;
  target: { mode: "source"; takeId: string } | { mode: "preview" | "formal"; recordId?: string };
};

export type ShortExcursion = { start: number; end: number; contrast: number };

export type ShotFrameResult =
  | { ok: false; message: string }
  | {
      ok: true;
      mode: ShotFrameRequest["target"]["mode"];
      targetId: string;
      sha256: string;
      snapshot: string;
      fileStartSec: number;
      fileEndSec: number;
      recordStartSec: number;
      recordEndSec: number;
      playbackRate: number;
      // Presentation times relative to fileStartSec. Frame numbers are local, not source indices.
      times: number[];
      images: string[];
      hints: ShortExcursion[];
      warning?: string;
      audio?: string;
    };
