import { useCallback, useEffect, useState } from "react";
import type { DirectorFeedbackNote } from "@shared/director-assistant-context";
import { studioSessionToken } from "../../store/studio-session";

type Draft = { text: string; noteId: string | null };
const drafts = new Map<string, Draft>();
let session = -1;

// Never cache account, attachment consent, history or media in a navigation draft.
export function useQuestionDraft(target: string, initial?: string) {
  const token = studioSessionToken();
  const key = JSON.stringify([token, target, initial ?? ""]);
  const [, refresh] = useState(0);
  const current = drafts.get(key);
  const set = useCallback((text: string, noteId: string | null = null) => {
    if (token !== studioSessionToken()) return;
    if (!text && !initial) drafts.delete(key);
    else drafts.set(key, { text, noteId });
    refresh(count => count + 1);
  }, [key, initial, token]);
  useEffect(() => {
    if (session === studioSessionToken()) return;
    session = studioSessionToken();
    drafts.clear();
  }, [key]);
  return { question: current?.text ?? initial ?? "", feedbackId: current?.noteId ?? null, setQuestion: set };
}

export function feedbackMatchesSelection(
  note: DirectorFeedbackNote, shotId: string, episodeId: string, takeId: string | null, timeline: string,
) {
  if (note.shotId && note.shotId !== shotId) return false;
  if (note.episodeId && note.episodeId !== episodeId) return false;
  if (note.takeId !== undefined && note.takeId !== takeId) return false;
  const timed = note.annotations?.length || note.episodeTimeSec != null || note.sourceTimeSec != null;
  return !(timed && note.episodeDigest && note.episodeDigest !== timeline);
}
