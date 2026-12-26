import { studioSessionToken, useStudioStore } from "../../store/useStudioStore";
import type { Shot } from "@shared/types/domain";

/** Keep a single explicit, local handoff. A later cut, revision or take invalidates it. */
export type CalibrationLink = { takeId: string; sourceSha: string; calibrationSha: string; frame: number; edgeSeen: boolean };
let last: { key: string; side: "left" | "right"; link?: CalibrationLink } | undefined;
let stop: (() => void) | undefined;
function identity(shot: Shot) {
  return JSON.stringify([studioSessionToken(),shot.id, shot.episodeId, shot.updatedAt, shot.selectedVideoTakeId, shot.visualPrompt,
    shot.performanceSheet, shot.durationSec, shot.trimInSec, shot.trimOutSec, shot.playbackRate]);
}
export function rememberContactSide(shot: Shot, side?: "left" | "right", link?: CalibrationLink) {
  stop?.();
  stop = undefined;
  last = side ? { key: identity(shot), side, link } : undefined;
  if (!side) return;
  stop = useStudioStore.subscribe((state, previous) => {
    if (state.activeShotId !== previous.activeShotId || state.activeEpisodeId !== previous.activeEpisodeId ||
        state.workspace?.project.id !== previous.workspace?.project.id) {
      rememberContactSide(shot);
    } else if (state.workspace !== previous.workspace) {
      const current = state.workspace?.shots.find(s => s.id === shot.id);
      if (!current || last?.key !== identity(current)) rememberContactSide(shot);
    }
  });
}
export function contactSide(shot: Shot) {
  return last?.key === identity(shot) ? last.side : undefined;
}

export function contactLink(shot: Shot) {
  return last?.key === identity(shot) ? last.link : undefined;
}
