import { useEffect, useRef, useState } from "react";
import type { ShotSpatialBlocking } from "@shared/types/spatial-stage";

const MAX_HISTORY = 30;

export function useSpatialBlockingHistory(params: {
  open: boolean;
  initial: ShotSpatialBlocking;
  transformNext: (prev: ShotSpatialBlocking, next: ShotSpatialBlocking) => ShotSpatialBlocking;
}) {
  const { open, initial, transformNext } = params;
  const [blocking, setBlocking] = useState<ShotSpatialBlocking>(initial);
  const pastRef = useRef<ShotSpatialBlocking[]>([]);
  const futureRef = useRef<ShotSpatialBlocking[]>([]);
  const currentRef = useRef<ShotSpatialBlocking>(initial);
  currentRef.current = blocking;
  const [, bump] = useState(0);

  function reset(next: ShotSpatialBlocking) {
    pastRef.current = [];
    futureRef.current = [];
    currentRef.current = next;
    setBlocking(next);
    bump((n) => n + 1);
  }

  function commit(next: ShotSpatialBlocking) {
    const prev = currentRef.current;
    const resolved = transformNext(prev, next);
    if (resolved === prev) return;
    pastRef.current = [...pastRef.current.slice(-(MAX_HISTORY - 1)), prev];
    futureRef.current = [];
    currentRef.current = resolved;
    setBlocking(resolved);
    bump((n) => n + 1);
  }

  function undo() {
    if (pastRef.current.length === 0) return;
    const prev = pastRef.current[pastRef.current.length - 1]!;
    pastRef.current = pastRef.current.slice(0, -1);
    futureRef.current = [currentRef.current, ...futureRef.current.slice(0, MAX_HISTORY - 1)];
    currentRef.current = prev;
    setBlocking(prev);
    bump((n) => n + 1);
  }

  function redo() {
    if (futureRef.current.length === 0) return;
    const next = futureRef.current[0]!;
    futureRef.current = futureRef.current.slice(1);
    pastRef.current = [...pastRef.current.slice(-(MAX_HISTORY - 1)), currentRef.current];
    currentRef.current = next;
    setBlocking(next);
    bump((n) => n + 1);
  }

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== "z") return;
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      e.preventDefault();
      if (e.shiftKey) redo();
      else undo();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  return {
    blocking,
    setBlockingDirect: setBlocking,
    reset,
    commit,
    undo,
    redo,
    canUndo: pastRef.current.length > 0,
    canRedo: futureRef.current.length > 0,
  };
}
