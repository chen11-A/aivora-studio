import { batchTransitionSchema, validateTransitions, type BatchTransition } from "../../shared/batch-transitions";
import type { ProjectStore } from "./project-store";
import { readArchiveReport } from "./archive-report";
import { readWorkspaceFromDb } from "./project-reader";
import { assertShotUnlocked } from "./shot-lock-ops";

export function applyBatchTransitions(projects: ProjectStore, raw: BatchTransition) {
  const input = batchTransitionSchema.parse(raw);
  return projects.withProjectDb(input.projectId, (db, dir) => db.transaction(() => {
    const ws = readWorkspaceFromDb(db, input.projectId, dir);
    const inverse = validateTransitions(ws, input);
    const now = new Date().toISOString();
    for (const c of input.changes) {
      assertShotUnlocked(db, c.shotId, "批改转场");
      assertShotUnlocked(db, c.nextId, "批改相邻转场");
      // Only the outgoing seam column belongs to this operation. No shot re-normalization.
      const result = db.run(`UPDATE shots SET seam_transition_type=?, updated_at=?
        WHERE id=? AND episode_id=? AND COALESCE(seam_transition_type,'cut')=?`,
        c.to, now, c.shotId, input.episodeId, c.from);
      if (Number(result.changes) !== 1) throw new Error("接缝已变化，整批已回滚。");
    }
    db.run("UPDATE projects SET updated_at=? WHERE id=?", now, input.projectId);
    const workspace = readWorkspaceFromDb(db, input.projectId, dir);
    validateTransitions(workspace, inverse);
    return { inverse, workspace: { ...workspace, ...readArchiveReport(dir) } };
  }));
}
