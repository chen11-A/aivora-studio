import { useEffect } from "react";
import type { Shot, Take } from "@shared/types/domain";
import { useEditHistoryStore } from "../../store/useEditHistoryStore";

function isTypingElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return Boolean(target.closest('input, textarea, select, button, a, [role="button"], [role="slider"], [contenteditable="true"]'));
}

export function useStoryboardHotkeys(params: {
  epShots: Shot[];
  currentShot: Shot | null;
  shotTakes: Take[];
  onSelectShot: (shotId: string) => void;
  onSelectTake: (shotId: string, takeId: string, kind: Take["kind"]) => void;
  onTogglePlay: () => void;
}): void {
  const { epShots, currentShot, onSelectShot, onTogglePlay } = params;

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.repeat || document.querySelector('[role="dialog"]')) return;
      const candidateArea = e.target instanceof HTMLElement ? e.target.closest<HTMLElement>('[data-take-keyboard-region]') : null;
      if (candidateArea && /^[1-9]$/.test(e.key) && !e.altKey && !e.ctrlKey && !e.metaKey) {
        const target = candidateArea.querySelectorAll<HTMLButtonElement>('[data-take-keyboard-item]')[Number(e.key) - 1];
        if (target) { e.preventDefault(); target.focus(); }
        return;
      }
      const textInput = e.target instanceof HTMLElement && Boolean(e.target.closest('input, textarea, select, [contenteditable="true"]'));
      if (textInput) return;
      if ((e.metaKey || e.ctrlKey) && !e.altKey) {
        const k = e.key.toLowerCase();
        if (k === "z" && !e.shiftKey) { e.preventDefault(); void useEditHistoryStore.getState().undo(); }
        else if (k === "y" || (k === "z" && e.shiftKey)) { e.preventDefault(); void useEditHistoryStore.getState().redo(); }
        return;
      }
      if (isTypingElement(e.target)) return;
      if (e.altKey || !currentShot) return;

      if (e.key === "ArrowUp" || e.key === "ArrowDown") {
        const idx = epShots.findIndex((s) => s.id === currentShot.id);
        if (idx < 0) return;
        const nextIdx = e.key === "ArrowUp" ? idx - 1 : idx + 1;
        if (nextIdx >= 0 && nextIdx < epShots.length) {
          e.preventDefault();
          onSelectShot(epShots[nextIdx]!.id);
        }
        return;
      }

      if (e.key === " ") {
        e.preventDefault();
        onTogglePlay();
        return;
      }

    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [epShots, currentShot, onSelectShot, onTogglePlay]);
}
