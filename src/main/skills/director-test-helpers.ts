import type { TakeKind } from "../../shared/types/domain";
import type { ProjectStore } from "../storage/project-store";

/** Explicit adoption for regression fixtures that require a selected synthetic take. */
export function addAndSelectSyntheticTake(
  projects: ProjectStore,
  input: { projectId: string; shotId: string; kind: TakeKind; label?: string },
) {
  const ws = projects.addSyntheticTake(input);
  const take = ws.takes
    .filter((item) => item.shotId === input.shotId && item.kind === input.kind)
    .sort((a, b) => b.versionNumber - a.versionNumber)[0]!;
  return projects.selectTake({
    projectId: input.projectId,
    shotId: input.shotId,
    takeId: take.id,
    kind: input.kind,
  });
}
