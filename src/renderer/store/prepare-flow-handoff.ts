import { evaluatePerformanceSheetState } from "@shared/performance-sheet";
import { evaluateEpisodeScriptSyncStatus, STALE_SCRIPT_GENERATION_MESSAGE } from "@shared/script-sync";
import type { GenerationPlan } from "@shared/types/jobs";
import { guardFormalPerformanceSheetCopy, isPerformanceSheetDraftDirty } from "../features/storyboard/performance-sheet-draft-state";
import { getDesktopClient } from "../lib/desktop-client";
import { flushPendingSaves, useStudioStore } from "./useStudioStore";

// Only prepare the local plan here. The confirmation screen owns any subsequent
// export or opening of a website. No renderer-composed prompt is a fallback.
export async function prepareFlowHandoff(
  shotId: string,
  isLatest: () => boolean,
  onPrepared: (plan: GenerationPlan) => void,
) {
  const state = useStudioStore.getState;
  const { workspace, activeEpisodeId: episodeId, activeShotId } = state();
  if (!workspace || !episodeId || activeShotId !== shotId) {
    state().showToast("请先选中本镜，再核对 Flow 转交内容。");
    return;
  }
  const projectId = workspace.project.id;
  let departed = false;
  const live = () => isLatest() && !departed;
  // Even leaving and returning to the same shot invalidates the old request.
  const unsubscribe = useStudioStore.subscribe((next) => {
    if (next.workspace?.project.id !== projectId || next.activeEpisodeId !== episodeId || next.activeShotId !== shotId)
      departed = true;
  });

  const readTarget = () => {
    if (!live()) return null;
    const current = state().workspace;
    const shot = current?.shots.find((s) => s.id === shotId && s.episodeId === episodeId);
    if (!current || !shot || !current.episodes.some((ep) => ep.id === episodeId)) return null;
    if (evaluateEpisodeScriptSyncStatus(current, episodeId).isStale) {
      state().showToast(STALE_SCRIPT_GENERATION_MESSAGE);
      return null;
    }
    const dirty = isPerformanceSheetDraftDirty(shotId);
    const status = evaluatePerformanceSheetState(current, shot).status;
    if (dirty || status !== "none") {
      const guard = guardFormalPerformanceSheetCopy({
        dirty, hasSavedSheet: Boolean(shot.performanceSheet), isPersistedStale: status === "needs_review",
      });
      if (!guard.allowed) {
        state().showToast(guard.reason);
        return null;
      }
    }
    return { current, usesSheet: status === "ready" };
  };

  try {
    if (!readTarget()) return;
    const saved = await flushPendingSaves();
    if (!live()) return;
    if (!saved || state().saveState === "error" || state().saveState === "saving") {
      state().showToast("本地修改尚未保存，请保存后再核对本镜。");
      return;
    }
    const prepared = readTarget();
    if (!prepared) return;
    const plan = await getDesktopClient().prepareGenerationPlan({
      projectId, shotId, kind: "video", flowExportOnly: true,
    });
    const latest = readTarget();
    if (!latest) return;
    if (prepared.current !== latest.current || state().saveState === "error" || state().saveState === "saving") {
      state().showToast("准备期间作品已更新，请重新核对本镜。");
      return;
    }
    if (plan.projectId !== projectId || plan.shotId !== shotId || plan.assetId || plan.kind !== "video" ||
        plan.capability !== "video" || plan.protocol !== "gemini-official" || plan.flowExportOnly !== true ||
        plan.canRun !== false || plan.providerSnapshotJson !== "" || plan.skippedStalePerformanceSheet ||
        Boolean(plan.usedPerformanceSheet) !== latest.usesSheet || (!plan.blockingReason && !plan.lockedInput?.finalPrompt?.trim())) {
      state().showToast("未取得与本镜一致的 Flow 本地转交计划，请重新核对。");
      return;
    }
    onPrepared(plan);
  } catch {
    if (live()) state().showToast("未能准备本镜的 Flow 转交内容，请重试。");
  } finally {
    unsubscribe();
  }
}
