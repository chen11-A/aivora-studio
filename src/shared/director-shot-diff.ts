import type { Shot } from "./types/domain";
import type { DirectorProposedShot } from "./types/jobs";

/** Fields written by proposal adoption that can overwrite an author's shot edits. */
export const DIRECTOR_SHOT_FIELDS = [
  "title",
  "scale",
  "cameraMove",
  "durationSec",
  "visualPrompt",
  "dialogue",
  "speaker",
  "subtitle",
  "keyBeat",
  "keyBeatReason",
  "videoPlanMode",
] as const;

export type DirectorShotField = (typeof DIRECTOR_SHOT_FIELDS)[number];

export type DirectorShotDifference = {
  field: DirectorShotField;
  baseline: unknown;
  current: unknown;
  proposed: unknown;
  conflict: boolean;
};

export function directorShotDifferences(
  baseline: Shot,
  current: Shot,
  proposed: DirectorProposedShot,
): DirectorShotDifference[] {
  return DIRECTOR_SHOT_FIELDS.flatMap((field) => {
    const base = baseline[field];
    const now = current[field];
    const next =
      proposed[field] ??
      (field === "keyBeat"
        ? false
        : field === "keyBeatReason"
          ? ""
          : field === "videoPlanMode"
            ? "paid_video"
            : undefined);
    if (next === undefined || (Object.is(base, now) && Object.is(now, next))) return [];
    return [
      {
        field,
        baseline: base,
        current: now,
        proposed: next,
        conflict: !Object.is(base, now) && !Object.is(base, next) && !Object.is(now, next),
      },
    ];
  });
}
