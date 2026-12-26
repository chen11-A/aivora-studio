import { resolveVisualFocus } from "../../shared/prompt-compiler-focus";
import { scopeHandActions } from "./scoped-video-action";
import { createHash } from "node:crypto";
import { evaluatePerformanceSheetState } from "../../shared/performance-sheet";
import { buildCompactPerformanceBlock } from "../../shared/prompt-compiler";
import type { ProjectWorkspace, Shot } from "../../shared/types/domain";
import type { GenerationPlan } from "../../shared/types/jobs";

/** Keep the video prompt, its approval digest and the review preview in sync. */
export function preparePerformanceSheet(
  workspace: ProjectWorkspace,
  shot: Shot | null | undefined,
  kind: GenerationPlan["kind"],
) {
  const video = kind === "video";
  const state = video && shot ? evaluatePerformanceSheetState(workspace, shot) : null;
  const sheet = shot?.performanceSheet;
  const ready = Boolean(sheet && state?.status === "ready");
  const stale = Boolean(sheet && state?.status === "needs_review");
  const scoped = ready && sheet && shot ? scopeHandActions(shot, sheet) : null;
  const block = ready && sheet ? `\n${buildCompactPerformanceBlock(scoped?.sheet ?? sheet)}` : "";
  const digest = ready && state
    ? `${state.currentDigest}:${createHash("sha256").update(block).digest("hex").slice(0, 16)}`
    : null;

  return {
    block,
    // A repair stores its verbatim description as the intent. Only suppress a
    // second copy when the complete hand-action sheet really goes to the model.
    coversSource: Boolean(scoped || (ready && sheet?.sourceMode === "ai" && sheet.beats.length &&
      shot?.visualPrompt.trim() && sheet.intent.trim() === shot.visualPrompt.trim() &&
      resolveVisualFocus(shot.visualPrompt) === "hand")),
    digest: video ? digest : undefined,
    constraints: ready && sheet ? sheet.keepConstraints : [],
    blockingReason: stale
      ? "已采用的表演单待复核，不能静默省略节拍。请到分镜表演单确认继续沿用、修改或明确清除后再准备生成。"
      : null,
    summary: {
      editOnlyNotes: scoped?.postNotes.length ? scoped.postNotes : undefined,
      usedPerformanceSheet: video ? ready : undefined,
      performanceProfile: ready && sheet ? sheet.profile : undefined,
      omittedPerformanceBlock: stale && sheet ? buildCompactPerformanceBlock(sheet) : undefined,
      skippedStalePerformanceSheet: video ? stale : undefined,
    },
  };
}
