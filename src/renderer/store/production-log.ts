import { useEffect } from "react";
import { z } from "zod";
import { StageIdSchema, type ProjectWorkspace } from "@shared/types/domain";
import { useStudioStore } from "./useStudioStore";

const time = z.number().int().nonnegative();
const RecordSchema = z.object({
  started: time,
  home: time.optional(),
  waiting: z.number().nonnegative().max(1_000_000).optional(),
  refunds: z.record(z.string().max(32), z.number().int().nonnegative().max(100_000_000)).optional(),
  path: z.array(z.object({ at: time, stage: StageIdSchema })).max(80),
  truncated: z.boolean().default(false),
  firstWatch: time.optional(),
  firstPreview: time.optional(),
  firstGood: time.optional(),
  minutes: z.number().nonnegative().max(1_000_000).optional(),
  points: z.number().int().nonnegative().max(1_000_000).optional(),
  screening: z.record(z.string().regex(/^[0-9a-f]{64}$/i), z.object({
    viewers: time.optional(), understood: time.optional(), wrongEdits: time.optional(), missed: time.optional(),
  })).optional(),
  // Only a digest of the reviewed identity, never the shot, prompt or file name.
  watched: z.array(z.string().regex(/^[0-9a-f]{64}$/)).max(5000).default([]),
});
export type ProductionLog = z.infer<typeof RecordSchema>;
const preference = "aivora.measure.v1.enabled";
export function enabled() {
  try { return localStorage.getItem(preference) === "yes"; } catch { return false; }
}
export function toggleLog(value: boolean) { localStorage.setItem(preference, value ? "yes" : "no"); }

export async function localDigest(parts: unknown[]) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(parts)));
  return Array.from(new Uint8Array(bytes), v => v.toString(16).padStart(2, "0")).join("");
}

export async function logKey(ws: ProjectWorkspace) {
  return "aivora.measure.v1." + await localDigest([ws.dirPath, ws.project.id, ws.project.createdAt]);
}

export function readLog(key: string): ProductionLog | undefined {
  const raw = localStorage.getItem(key);
  if (!raw) return;
  return RecordSchema.parse(JSON.parse(raw));
}
export function updateLog(key: string, change: (old: ProductionLog) => ProductionLog) {
  if (!enabled()) return;
  const log = RecordSchema.parse(change(readLog(key) ?? { started: Date.now(), path: [], watched: [], truncated: false }));
  localStorage.setItem(key, JSON.stringify(log));
  window.dispatchEvent(new Event("aivora:production-log"));
  return log;
}

// Additional timing is opt-in, local to this computer and never included in archives.
export function useProductionLog() {
  useEffect(() => {
    let home = !useStudioStore.getState().workspace && enabled() ? Date.now() : undefined;
    const off = useStudioStore.subscribe((state, prev) => {
      const ws = state.workspace;
      const start = ws && (prev.workspace?.dirPath !== ws.dirPath || prev.workspace?.project.id !== ws.project.id);
      if (!ws) {
        if (prev.workspace) home = enabled() ? Date.now() : undefined;
        return;
      }
      const homeAt = start ? home : undefined;
      if (start) home = undefined;
      const stage = state.activeStage;
      const preview = state.lastExportResult;
      const exported = preview !== prev.lastExportResult && preview?.ok && preview.outputPath && preview.exportMode === "preview";
      if (!ws || (!start && stage === prev.activeStage && !exported) || !enabled()) return;
      const at = Date.now();
      void logKey(ws).then(key => {
        const current = useStudioStore.getState().workspace;
        if (current?.project.id !== ws.project.id || current?.dirPath !== ws.dirPath || !enabled()) return;
        updateLog(key, log => {
          if (!log.path.length && homeAt !== undefined && homeAt <= at) log.home = homeAt;
          log.started = Math.min(log.started, at);
          if (exported) log.firstPreview ??= at;
          if (start || stage !== log.path.at(-1)?.stage) {
            log.path.push({ at, stage });
            if (log.path.length > 80) { log.path.shift(); log.truncated = true; }
          }
          return log;
        });
      }).catch(() => { /* A storage problem must never interrupt editing. */ });
    });
    return off;
  }, []);
}
