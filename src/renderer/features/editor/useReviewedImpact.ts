import { useEffect, useState } from "react";
import { isVideoMediaPath } from "@shared/media-selection";
import { hasDynamicPostMotion, motionReviewBasis } from "@shared/motion-review";
import type { Shot, Take } from "@shared/types/domain";
import { getDesktopClient } from "../../lib/desktop-client";
import { studioSessionToken } from "../../store/studio-session";

// The monitor never grants permission. A new review, project session, playback start
// or source change immediately retires the cached preview permission.
export const motionReviewEvents = new EventTarget();

export function useReviewedImpact(projectId: string, shot: Shot | null | undefined,
  take: Take | undefined, playing: boolean): Shot["impactFx"] {
  const [revision, setRevision] = useState(0);
  const [approved, setApproved] = useState("");
  const shotId = shot?.id;
  const video = take && (take.kind === "video" || isVideoMediaPath(take.mediaPath));
  const required = shot && take && video && hasDynamicPostMotion(shot);
  const basis = required ? motionReviewBasis(shot, take) : "";
  const key = JSON.stringify([studioSessionToken(), projectId, basis, playing, revision]);
  useEffect(() => {
    if (!basis) return;
    const retire = () => setApproved("");
    const reload = () => setRevision(prev => prev + 1);
    motionReviewEvents.addEventListener("pending", retire);
    motionReviewEvents.addEventListener("saved", reload);
    return () => {
      motionReviewEvents.removeEventListener("pending", retire);
      motionReviewEvents.removeEventListener("saved", reload);
    };
  }, [basis]);

  useEffect(() => {
    setApproved("");
    if (!basis || !shotId) return;
    let current = true;
    const cancel = () => { current = false; };
    motionReviewEvents.addEventListener("pending", cancel);
    async function refresh(id: string) {
      const { review, decision } = await getDesktopClient().v33SpatialEvaluateMotionOverlay({ projectId, shotId: id });
      if (current && decision.allowDynamicShake && decision.reviewValid && review?.overlayApproved &&
          review.projectId === projectId && review.shotId === id && review.basis === basis) {
        setApproved(key);
      }
    }
    void refresh(shotId).catch(() => { if (current) setApproved(""); });
    return () => {
      current = false;
      motionReviewEvents.removeEventListener("pending", cancel);
    };
  }, [projectId, shotId, basis, key]);
  return !basis || approved === key ? shot?.impactFx : "none";
}
