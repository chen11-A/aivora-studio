import { formatFlowPromptForShot } from "../../shared/performance-sheet";
import { performanceContractConflict } from "../../shared/performance-sheet-contract";
import { visualFocusConflict } from "../../shared/prompt-compiler";
import type { ProjectWorkspace, Shot } from "../../shared/types/domain";
import { firstFrameCriticalBlock } from "./first-frame-critical-review";

export function flowDispatchBlock(ws: ProjectWorkspace, shot: Shot) {
  const critical = firstFrameCriticalBlock(ws, shot);
  if (critical) return critical;
  const resolved = formatFlowPromptForShot({ workspace: ws, shot });
  if (resolved.skippedStaleSheet) return "表演单待复核，确认沿用、修改或清除后再外采。";
  return visualFocusConflict(shot.visualPrompt) || performanceContractConflict(
    shot.visualPrompt, resolved.usedPerformanceSheet ? shot.performanceSheet ?? null : null,
    shot.negativePrompt, resolved.prompt,
  );
}
