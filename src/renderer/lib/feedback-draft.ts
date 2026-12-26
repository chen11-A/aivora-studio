import { useEffect, useSyncExternalStore } from "react";
import type { ShotFeedbackAnnotation } from "@shared/types/shot-feedback";
import { studioSessionToken } from "../store/studio-session";

// Session-only drafts. Only explicitly saved comments go into the work.
type Draft = { version: string; text: string; marks: ShotFeedbackAnnotation[] };
const empty: Draft = { version: "", text: "", marks: [] };
const drafts = new Map<string, Draft>();
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useFeedbackDraft(projectId: string, episodeId: string, shotId: string, anchor: unknown) {
  const session = studioSessionToken();
  const key = JSON.stringify([session, projectId, episodeId, shotId]);
  useEffect(() => {
    for (const old of drafts.keys()) if (!old.startsWith("[" + session + ",")) drafts.delete(old);
  }, [session]);
  const version = JSON.stringify(anchor ?? null);
  const read = () => drafts.get(key) ?? empty;
  const draft = useSyncExternalStore(subscribe, read, read);
  function setDraft(text: string, marks: ShotFeedbackAnnotation[], rebind = false) {
    if (session !== studioSessionToken()) return;
    const old = read();
    if (!text && !marks.length) drafts.delete(key);
    else {
      if (old !== empty && old.version !== version && !rebind) return;
      drafts.set(key, { version, text, marks });
    }
    for (const listener of listeners) listener();
  }
  function clearSaved() {
    if (draft === read()) setDraft("", []);
  }
  return { draft, key, setDraft, clearSaved, changed: draft !== empty && draft.version !== version };
}
