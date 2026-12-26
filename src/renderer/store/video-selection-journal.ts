import { z } from "zod";
import { TakeSelectionSnapshotSchema, takeSelectionSnapshot } from "@shared/take-selection-history";
import type { ProjectWorkspace } from "@shared/types/domain";
import type { EditHistoryCommand } from "./useEditHistoryStore";

const selection = z.object({
  kind: z.literal("take_select"), takeKind: z.literal("video"),
  projectId: z.string(), episodeId: z.string(), shotId: z.string(),
  timestampMs: z.number(), label: z.string(),
  beforeTakeId: z.string(), afterTakeId: z.string(),
  beforeState: TakeSelectionSnapshotSchema, afterState: TakeSelectionSnapshotSchema,
});
const record = z.object({ command: selection, media: z.string() });
const stack = z.array(record).max(50);
const journal = z.object({ undoStack: stack, redoStack: stack });
type Stacks = { undoStack: EditHistoryCommand[]; redoStack: EditHistoryCommand[] };

const key = (ws: ProjectWorkspace) => "aivora.selection.v1:" + JSON.stringify([ws.project.id, ws.dirPath]);

function identity(ws: ProjectWorkspace, cmd: z.infer<typeof selection>) {
  if (cmd.projectId !== ws.project.id || !ws.shots.some(s => s.id === cmd.shotId && s.episodeId === cmd.episodeId) ||
      cmd.beforeState.selectedVideoTakeId !== cmd.beforeTakeId || cmd.afterState.selectedVideoTakeId !== cmd.afterTakeId) return null;
  const media = [];
  for (const state of [cmd.beforeState, cmd.afterState]) {
    for (const [kind, id] of [["video", state.selectedVideoTakeId], ["speech", state.selectedSpeechTakeId],
      ["video", state.preservedNativeAudio?.sourceTakeId]] as const) {
      if (!id) continue;
      const t = ws.takes.find(t => t.id === id && t.shotId === cmd.shotId && t.kind === kind && !t.rejected);
      if (!t) return null;
      media.push([t.id, t.mediaPath, t.mediaSha256, t.createdAt]);
    }
  }
  return JSON.stringify(media);
}

export function saveSelections(ws: ProjectWorkspace, stacks: Stacks) {
  const encode = (items: EditHistoryCommand[]) => items.slice(-50).flatMap(item => {
    if (item.kind !== "take_select" || item.takeKind !== "video") return [];
    const parsed = selection.safeParse(item);
    if (!parsed.success) return [];
    const media = identity(ws, parsed.data);
    return media ? [{ command: parsed.data, media }] : [];
  });
  try {
    localStorage.setItem(key(ws), JSON.stringify({ undoStack: encode(stacks.undoStack), redoStack: encode(stacks.redoStack) }));
    return true;
  } catch { return false; }
}

export function loadSelections(ws: ProjectWorkspace): Stacks {
  try {
    const data = journal.parse(JSON.parse(localStorage.getItem(key(ws)) ?? "null"));
    // Walk each shot backwards. A gap invalidates earlier operations for that shot only.
    const decode = (items: z.infer<typeof stack>, undo: boolean) => {
      const current = new Map(ws.shots.map(s => [s.id, JSON.stringify(takeSelectionSnapshot(s))]));
      return items.reverse().flatMap(({ command: cmd, media }) => {
        const expected = undo ? cmd.afterState : cmd.beforeState;
        if (identity(ws, cmd) !== media || current.get(cmd.shotId) !== JSON.stringify(expected)) {
          current.delete(cmd.shotId);
          return [];
        }
        current.set(cmd.shotId, JSON.stringify(undo ? cmd.beforeState : cmd.afterState));
        return [cmd];
      }).reverse();
    };
    return { undoStack: decode(data.undoStack, true), redoStack: decode(data.redoStack, false) };
  } catch { return { undoStack: [], redoStack: [] }; }
}
