import { studioSessionToken } from "../../store/studio-session";
import type { Shot } from "@shared/types/domain";

/** Keep a single explicit, local handoff. A later cut, revision or take invalidates it. */
let last: { key: string; side: "left" | "right" } | undefined;
function identity(shot: Shot) {
  return JSON.stringify([studioSessionToken(),shot.id, shot.episodeId, shot.updatedAt, shot.selectedVideoTakeId, shot.visualPrompt,
    shot.performanceSheet, shot.durationSec, shot.trimInSec, shot.trimOutSec, shot.playbackRate]);
}
export function rememberContactSide(shot: Shot, side?: "left" | "right") {
  last = side ? { key: identity(shot), side } : undefined;
}
export function contactSide(shot: Shot) {
  return last?.key === identity(shot) ? last.side : undefined;
}

