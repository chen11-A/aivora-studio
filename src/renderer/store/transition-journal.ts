import { z } from "zod";
import { batchTransitionSchema, type BatchTransition } from "@shared/batch-transitions";
import type { ProjectWorkspace } from "@shared/types/domain";
import type { EditHistoryCommand } from "./useEditHistoryStore";

const command = z.object({
  kind: z.literal("transition_batch"), timestampMs: z.number(), label: z.string().max(120),
  projectId: z.string(), episodeId: z.string(), before: batchTransitionSchema, after: batchTransitionSchema,
}).strict();
export type TransitionCommand = z.infer<typeof command>;
type Stacks = { undoStack: EditHistoryCommand[]; redoStack: EditHistoryCommand[] };
const key = (ws: ProjectWorkspace) => "aivora.transition.v1:" + JSON.stringify([ws.project.id, ws.dirPath]);

export function recordTransitions(stacks: Stacks, request: BatchTransition, inverse: BatchTransition): Stacks {
  const { projectId, episodeId } = request;
  const cmd: TransitionCommand = { kind: "transition_batch", projectId, episodeId, before: inverse, after: request,
    label: "批改 " + request.changes.length + " 处转场", timestampMs: Date.now() };
  return {
    undoStack: [...stacks.undoStack.slice(-49), cmd],
    redoStack: stacks.redoStack.filter(c => c.projectId !== projectId || (c.episodeId && c.episodeId !== episodeId)),
  };
}

export function saveTransitionJournal(ws: ProjectWorkspace, stacks: Stacks, previous: Stacks) {
  const isBatch = (c: EditHistoryCommand) => c.kind === "transition_batch" && c.projectId === ws.project.id;
  if (![stacks.undoStack, stacks.redoStack, previous.undoStack, previous.redoStack].some(a => a.some(isBatch))) return true;
  try {
    localStorage.setItem(key(ws), JSON.stringify({
      undoStack: stacks.undoStack.filter(isBatch).slice(-50), redoStack: stacks.redoStack.filter(isBatch).slice(-50),
    }));
    return true;
  } catch { return false; }
}

export function loadTransitionJournal(ws: ProjectWorkspace, existing: Stacks): Stacks {
  try {
    const stack = z.array(command).max(50);
    const stored = z.object({ undoStack: stack, redoStack: stack }).parse(JSON.parse(localStorage.getItem(key(ws)) ?? "null"));
    const valid = (c: TransitionCommand) => c.projectId === ws.project.id &&
      ws.episodes.some(e => e.id === c.episodeId) &&
      [c.before, c.after].every(b => b.projectId === c.projectId && b.episodeId === c.episodeId) &&
      c.before.changes.length === c.after.changes.length && c.before.changes.every((change,i) => {
        const other = c.after.changes[i]!;
        return other.shotId === change.shotId && other.nextId === change.nextId && other.to === change.from && other.from === change.to;
      });
    return {
      undoStack: [...existing.undoStack, ...stored.undoStack.filter(valid)].sort((a,b) => a.timestampMs - b.timestampMs).slice(-50),
      redoStack: [...existing.redoStack, ...stored.redoStack.filter(valid)].sort((a,b) => b.timestampMs - a.timestampMs).slice(-50),
    };
  } catch { return existing; }
}
