import type { DirectorCharacterResolution, DirectorUndoRecordStatus } from "@shared/director-v33-types";
import type { DirectorProposal } from "@shared/types/jobs";
import type { ActionPolishProposal, ScreenwriterOutlineProposal, ScreenwriterSceneDraft, ScriptReviewReport } from "@shared/types/story-pipeline";

import { flushPendingSaves, useStudioStore } from "./useStudioStore";
import { studioSessionToken } from "./studio-session";

export type DirectorProposalTarget = {
  projectId: string;
  episodeId: string;
  episodeTitle: string;
};

export type StoryPipelineStateSlice = {
  directorLoading: boolean;
  directorProposal: DirectorProposal | null;
  directorProposalTarget: DirectorProposalTarget | null;
  directorApplyError: string | null;
  directorSplitError: string | null;
  softTargetShotsPerScene: number;
  screenwriterOpen: boolean;
  screenwriterProjectId: string | null;
  screenwriterOutline: ScreenwriterOutlineProposal | null;
  liveReviewReport: ScriptReviewReport | null;
  actionPolishLoadingShotId: string | null;
  actionPolishProposal: ActionPolishProposal | null;
  lastUndoToken: string | null;
  directorUndoStatus?: DirectorUndoRecordStatus | null;
};

export type StoryPipelineActions = {
  setSoftTargetShotsPerScene: (target: number) => void;
  closeDirectorProposal: () => void;
  clearDirectorSplitError: () => void;
  closeScreenwriterOutline: () => void;
  setScreenwriterOutline: (outline: ScreenwriterOutlineProposal | null) => void;
  openScreenwriterModal: (rawText?: string) => Promise<void>;
  proposeScreenwriterOutline: (rawText: string, defaultTitle?: string) => Promise<void>;
  applyScreenwriterOutline: (replaceEmptyFirstEpisode?: boolean) => Promise<string | null>;
  syncDirectorUndoState: () => Promise<void>;
  migrateLegacyDirectorUndo: () => Promise<boolean>;
  proposeDirector: (options?: {
    facts?: import("../../shared/types/story-facts").StoryFactSelection;
    sceneDrafts?: ScreenwriterSceneDraft[];
    softTargetShotsPerScene?: number;
    mode?: "ai" | "offline";
    offlineOption?: "conservative" | "compact";
  }) => Promise<void>;
  applyDirector: (options?: {
    allowIncompleteEnding?: boolean;
    allowDialogueAdaptation?: boolean;
    allowNormalizations?: boolean;
    shotFieldChoices?: Record<string, "keep" | "proposal">;
    characterResolutions?: Record<string, DirectorCharacterResolution>;
  }) => Promise<boolean>;
  undoDirector: () => Promise<void>;
  runLiveEpisodeReview: () => Promise<void>;
  clearLiveReviewReport: () => void;
  proposeActionPolish: (shotId: string) => Promise<void>;
  closeActionPolish: () => void;
};

export function showToast(message: string) {
  useStudioStore.getState().showToast(message, 3600);
}

export async function flushEdits(actionLabel: string): Promise<{ ok: boolean; errorMessage: string | null }> {
  const session = studioSessionToken();
  const ok = await flushPendingSaves();
  if (session !== studioSessionToken()) return { ok: false, errorMessage: null };
  if (!ok) {
    const errorMessage = `本地保存失败，已拦截「${actionLabel}」以防使用旧内容，请先重试保存。`;
    useStudioStore.setState({ saveState: "error" });
    showToast(errorMessage);
    return { ok: false, errorMessage };
  }
  return { ok: true, errorMessage: null };
}

export function normalizeOutlineForApply(outline: ScreenwriterOutlineProposal): ScreenwriterOutlineProposal {
  return {
    ...outline,
    episodes: outline.episodes.map((ep, eIdx) => ({
      ...ep,
      title: (ep.title.trim() || `第 ${eIdx + 1} 集`).slice(0, 112),
      scenes: ep.scenes.map((sc, sIdx) => ({
        ...sc,
        title: (sc.title.trim() || `第 ${sIdx + 1} 场`).slice(0, 112),
      })),
    })),
  };
}
