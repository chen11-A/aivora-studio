import type { ProjectWorkspace, TakeKind } from "@shared/types/domain";
import { useEditHistoryStore } from "./useEditHistoryStore";

export function recordImportedSelection(beforeWorkspace: ProjectWorkspace, afterWorkspace: ProjectWorkspace, shotId: string, kind: TakeKind) {
  const before = beforeWorkspace.shots.find((shot) => shot.id === shotId), after = afterWorkspace.shots.find((shot) => shot.id === shotId);
  const previous = kind === "video" ? before?.selectedVideoTakeId : kind === "image" ? before?.selectedImageTakeId : before?.selectedSpeechTakeId;
  const selected = kind === "video" ? after?.selectedVideoTakeId : kind === "image" ? after?.selectedImageTakeId : after?.selectedSpeechTakeId;
  if (selected) useEditHistoryStore.getState().recordTakeSelect({ projectId: beforeWorkspace.project.id, shotId, takeKind: kind, beforeTakeId: previous ?? null, afterTakeId: selected, beforeShot: before, afterShot: after });
}
