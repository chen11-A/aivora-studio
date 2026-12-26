import { evaluateEpisodeScriptSyncStatus } from "@shared/script-sync";
import { isCreativeBriefOnly } from "@shared/story-intake";
import { screenplayTargetSeconds } from "@shared/screenplay-writing";
import { useEffect, useState } from "react";

import { useAiGenerationStore } from "../../store/useAiGenerationStore";
import { useStudioStore } from "../../store/useStudioStore";

export const SOFT_TARGET_OPTIONS = ["12", "16", "20", "24"] as const;

export function useScriptStage() {
  const workspace = useStudioStore((s) => s.workspace);
  const activeEpisodeId = useStudioStore((s) => s.activeEpisodeId);
  const sidebarCollapsed = useStudioStore((s) => s.sidebarCollapsed);
  const toggleSidebar = useStudioStore((s) => s.toggleSidebar);
  const selectEpisode = useStudioStore((s) => s.selectEpisode);
  const createEpisode = useStudioStore((s) => s.createEpisode);
  const editEpisodeScript = useStudioStore((s) => s.editEpisodeScript);
  const selectShot = useStudioStore((s) => s.selectShot);
  const setStage = useStudioStore((s) => s.setStage);

  const directorLoading = useAiGenerationStore((s) => s.directorLoading);
  const lastUndoToken = useAiGenerationStore((s) => s.lastUndoToken);
  const directorUndoStatus = useAiGenerationStore((s) => s.directorUndoStatus);
  const softTargetShotsPerScene = useAiGenerationStore((s) => s.softTargetShotsPerScene);
  const setSoftTargetShotsPerScene = useAiGenerationStore((s) => s.setSoftTargetShotsPerScene);
  const openScreenwriterModal = useAiGenerationStore((s) => s.openScreenwriterModal);
  const proposeDirector = useAiGenerationStore((s) => s.proposeDirector);
  const undoDirector = useAiGenerationStore((s) => s.undoDirector);
  const migrateLegacyDirectorUndo = useAiGenerationStore((s) => s.migrateLegacyDirectorUndo);
  const syncDirectorUndoState = useAiGenerationStore((s) => s.syncDirectorUndoState);
  const liveReviewReport = useAiGenerationStore((s) => s.liveReviewReport);
  const clearLiveReviewReport = useAiGenerationStore((s) => s.clearLiveReviewReport);
  const clearDirectorSplitError = useAiGenerationStore((s) => s.clearDirectorSplitError);
  const runLiveEpisodeReview = useAiGenerationStore((s) => s.runLiveEpisodeReview);
  const directorProposal = useAiGenerationStore((s) => s.directorProposal);
  const directorProposalTarget = useAiGenerationStore((s) => s.directorProposalTarget);
  const closeDirectorProposal = useAiGenerationStore((s) => s.closeDirectorProposal);
  const [reviewExpanded, setReviewExpanded] = useState(false);
  const [migratingUndo, setMigratingUndo] = useState(false);

  const projectId = workspace?.project.id ?? null;
  useEffect(() => {
    clearLiveReviewReport();
    clearDirectorSplitError();
    setReviewExpanded(false);
    if (directorProposalTarget && projectId && directorProposalTarget.projectId !== projectId) {
      closeDirectorProposal();
    }
    if (projectId) void syncDirectorUndoState();
  }, [
    projectId,
    activeEpisodeId,
    syncDirectorUndoState,
    clearLiveReviewReport,
    clearDirectorSplitError,
    directorProposalTarget,
    closeDirectorProposal,
  ]);

  if (!workspace) return null;
  const episode = workspace.episodes.find((e) => e.id === activeEpisodeId) ?? workspace.episodes[0];
  const waitingOtherEpisodeProposal =
    directorProposal &&
    directorProposalTarget &&
    directorProposalTarget.projectId === workspace.project.id &&
    episode &&
    directorProposalTarget.episodeId !== episode.id
      ? directorProposalTarget
      : null;
  const episodeScenes = workspace.scenes
    .filter((sc) => sc.episodeId === episode?.id)
    .sort((a, b) => a.orderIndex - b.orderIndex);
  const episodeShots = workspace.shots
    .filter((sh) => sh.episodeId === episode?.id)
    .sort((a, b) => a.orderIndex - b.orderIndex);
  const scriptText = episode?.scriptText ?? "";
  const briefOnly = isCreativeBriefOnly(scriptText);
  const scriptSync = episode ? evaluateEpisodeScriptSyncStatus(workspace, episode.id) : null;
  const paragraphs = scriptText
    .split(/\n+/)
    .map((line) => line.trim())
    .filter(Boolean);
  const charCount = scriptText.replace(/\s+/g, "").length;
  const estDurationSec = screenplayTargetSeconds(scriptText) ?? (charCount === 0 ? 0 : Math.max(8, Math.round(charCount / 4.2)));

  function handleJumpToIssueShot(shotId: string | null) {
    if (!shotId) return;
    selectShot(shotId);
    void setStage("storyboard");
  }

  async function handleMigrateLegacyUndo() {
    if (migratingUndo) return;
    setMigratingUndo(true);
    try {
      await migrateLegacyDirectorUndo();
    } finally {
      setMigratingUndo(false);
    }
  }

  const canUndoLive =
    directorUndoStatus ? directorUndoStatus.canUndo : Boolean(lastUndoToken);
  return {
    workspace, sidebarCollapsed, toggleSidebar, selectEpisode, createEpisode, editEpisodeScript,
    directorLoading, directorUndoStatus, softTargetShotsPerScene, setSoftTargetShotsPerScene,
    openScreenwriterModal, proposeDirector, undoDirector, liveReviewReport, runLiveEpisodeReview,
    closeDirectorProposal, reviewExpanded, setReviewExpanded, migratingUndo, episode,
    waitingOtherEpisodeProposal, episodeScenes, episodeShots, scriptText, briefOnly, scriptSync,
    paragraphs, charCount, estDurationSec, handleJumpToIssueShot, handleMigrateLegacyUndo,
    canUndoLive,
  };
}
