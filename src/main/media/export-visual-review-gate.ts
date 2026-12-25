import { pendingTimedVisualReviews } from "../../shared/timed-visual-review";
import type { ProjectWorkspace } from "../../shared/types/domain";
import { timedVisualIntegrityIssues } from "./timed-visual-integrity";
import { motionReviewProblems } from "./motion-review-integrity";

export function exportVisualReviewProblem(workspace: ProjectWorkspace, projectDir: string, episodeId: string): string | null {
  const motion = motionReviewProblems(workspace, episodeId)[0];
  if (motion) return motion;
  const pending = pendingTimedVisualReviews(workspace, episodeId);
  if (pending.length) return `${pending[0]}与当前视频版本的对应关系待核对，请逐项复核时码后再导出。`;
  return timedVisualIntegrityIssues(workspace, projectDir, episodeId)[0] ?? null;
}
