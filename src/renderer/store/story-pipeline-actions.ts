import { captureWorkspaceReply, studioSessionToken } from "./studio-session";

import type { AivoraDesktopApi } from "@shared/ipc-contract";
import { useStudioStore } from "./useStudioStore";
import {
  type DirectorProposalTarget,
  type StoryPipelineStateSlice,
  type StoryPipelineActions,
  showToast,
  flushEdits,
  normalizeOutlineForApply,
} from "./story-pipeline-helpers";
export { type DirectorProposalTarget, type StoryPipelineStateSlice, type StoryPipelineActions } from "./story-pipeline-helpers";

export function createStoryPipelineActions<T extends StoryPipelineStateSlice>(
  client: AivoraDesktopApi,
  set: (partial: Partial<T>) => void,
  get: () => T & StoryPipelineActions,
): StoryPipelineActions {
  let directorReqSeq = 0;
  let undoSyncSeq = 0;
  let applyingSession: number | null = null;
  let reviewSeq = 0, polishSeq = 0;
  let outlineSeq = 0;
  let outlineLoading: number | null = null;
  let outlineTarget: { projectId: string; episodeId: string; scriptText: string } | null = null;

  return {
    setSoftTargetShotsPerScene(target) {
      set({ softTargetShotsPerScene: Math.max(6, Math.min(40, target)) } as Partial<T>);
    },
    closeDirectorProposal() {
      set({
        directorProposal: null,
        directorProposalTarget: null,
        directorApplyError: null,
        directorSplitError: null,
      } as Partial<T>);
    },
    clearDirectorSplitError() {
      set({ directorSplitError: null } as Partial<T>);
    },
    closeScreenwriterOutline() {
      outlineSeq++;
      outlineTarget = null;
      if (outlineLoading === studioSessionToken()) set({ directorLoading: false } as Partial<T>);
      outlineLoading = null;
      set({
        screenwriterOpen: false,
        screenwriterOutline: null,
        screenwriterProjectId: null,
      } as Partial<T>);
    },
    setScreenwriterOutline(outline) {
      set({ screenwriterOutline: outline } as Partial<T>);
    },
    clearLiveReviewReport() {
      set({ liveReviewReport: null } as Partial<T>);
    },
    closeActionPolish() {
      set({ actionPolishProposal: null } as Partial<T>);
    },

    async syncDirectorUndoState() {
      const reply = captureWorkspaceReply();
      const { workspace, activeEpisodeId } = useStudioStore.getState();
      const epId = activeEpisodeId ?? workspace?.episodes[0]?.id;
      if (!workspace || !epId) {
        set({ lastUndoToken: null, directorUndoStatus: null } as Partial<T>);
        return;
      }
      const reqProjectId = workspace.project.id;
      const seq = ++undoSyncSeq;
      const [res, v33Status] = await Promise.all([
        typeof client.getDirectorUndoState === "function"
          ? client.getDirectorUndoState({ projectId: reqProjectId, episodeId: epId })
          : Promise.resolve({ undoToken: null }),
        typeof client.directorInspectUndoStatusV33 === "function"
          ? client
              .directorInspectUndoStatusV33({ projectId: reqProjectId, episodeId: epId })
              .catch(() => null)
          : Promise.resolve(null),
      ]);
      if (!reply.active()) return;
      const curState = useStudioStore.getState();
      const curEpId = curState.activeEpisodeId ?? curState.workspace?.episodes[0]?.id;
      if (seq === undoSyncSeq && curState.workspace?.project.id === reqProjectId && curEpId === epId) {
        const effectiveUndoToken =
          v33Status && !v33Status.canUndo ? null : (v33Status?.undoToken ?? res.undoToken);
        set({
          lastUndoToken: effectiveUndoToken,
          directorUndoStatus: v33Status,
        } as Partial<T>);
      }
    },

    async migrateLegacyDirectorUndo() {
      const reply = captureWorkspaceReply();
      const { workspace, activeEpisodeId } = useStudioStore.getState();
      const epId = activeEpisodeId ?? workspace?.episodes[0]?.id;
      if (!workspace || !epId || typeof client.directorMigrateLegacyUndoV33 !== "function") {
        return false;
      }
      const currentStatus = get().directorUndoStatus;
      const res = await client.directorMigrateLegacyUndoV33({
        projectId: workspace.project.id,
        episodeId: epId,
        undoToken: currentStatus?.undoToken ?? get().lastUndoToken,
      });
      if (!reply.active()) return false;
      set({
        directorUndoStatus: res.status,
        lastUndoToken: res.status.canUndo ? res.status.undoToken : null,
      } as Partial<T>);
      showToast(res.message);
      return res.ok;
    },

    async openScreenwriterModal(rawText) {
      if (!(await flushEdits("预分集与分场")).ok) return;
      const { workspace, activeEpisodeId } = useStudioStore.getState();
      const ep = workspace?.episodes.find((e) => e.id === activeEpisodeId) ?? workspace?.episodes[0];
      set({
        screenwriterOpen: true,
        screenwriterOutline: null,
        screenwriterProjectId: workspace?.project.id ?? null,
      } as Partial<T>);
      const text = (rawText ?? ep?.scriptText ?? "").trim();
      if (workspace && text) {
        await get().proposeScreenwriterOutline(text, ep?.title);
      }
    },

    async proposeScreenwriterOutline(rawText, defaultTitle) {
      const reply = captureWorkspaceReply();
      const { workspace, activeEpisodeId } = useStudioStore.getState();
      const episode = workspace?.episodes.find((e) => e.id === activeEpisodeId) ?? workspace?.episodes[0];
      if (!workspace || !episode) return;
      const req = ++outlineSeq;
      outlineLoading = studioSessionToken();
      outlineTarget = null;
      set({ screenwriterOutline: null } as Partial<T>);
      const reqProjectId = workspace.project.id;
      set({ directorLoading: true } as Partial<T>);
      try {
        const res = await client.proposeScreenwriterOutline({
          projectId: reqProjectId,
          rawText,
          defaultTitle,
        });
        if (!reply.active() || req !== outlineSeq) return;
        if (res.ok && res.outline && useStudioStore.getState().workspace?.project.id === reqProjectId) {
          outlineTarget = { projectId: reqProjectId, episodeId: episode.id, scriptText: episode.scriptText };
          set({ screenwriterOutline: res.outline, screenwriterProjectId: reqProjectId } as Partial<T>);
        }
        showToast(res.message);
      } catch (err) {
        if (reply.active() && req === outlineSeq) showToast(err instanceof Error ? err.message : "预分集/预分场分析失败");
      } finally {
        if (reply.active() && req === outlineSeq) {
          outlineLoading = null;
          set({ directorLoading: false } as Partial<T>);
        }
      }
    },

    async applyScreenwriterOutline(replaceEmptyFirstEpisode = true) {
      const reply = captureWorkspaceReply();
      const { workspace, activeEpisodeId } = useStudioStore.getState();
      const outline = get().screenwriterOutline;
      const target = outlineTarget;
      if (!workspace || !outline || get().directorLoading) return null;
      if (!target || target.projectId !== workspace.project.id ||
          target.episodeId !== (activeEpisodeId ?? workspace.episodes[0]?.id)) {
        showToast("已切换分集，请重新生成分场提案。");
        return null;
      }
      set({ directorLoading: true } as Partial<T>);
      try {
        if (!(await flushEdits("写入分集与场次")).ok || !reply.active()) return null;
        const safeOutline = normalizeOutlineForApply(outline);
        const res = await client.applyScreenwriterOutline({
          projectId: workspace.project.id,
          outline: safeOutline,
          replaceEmptyFirstEpisode,
          replaceEpisodeId: replaceEmptyFirstEpisode ? target.episodeId : null,
          expectedScriptText: replaceEmptyFirstEpisode ? target.scriptText : undefined,
        });
        if (!reply.active()) return null;
        if (res.ok && res.workspace) {
          if (!reply.apply(res.workspace)) return null;
          const targetEpId = res.createdEpisodeIds?.[0] ?? res.workspace.episodes[0]?.id ?? null;
          const targetShotId =
            res.workspace.shots.find((s) => s.episodeId === targetEpId)?.id ??
            res.workspace.shots[0]?.id ??
            null;
          if (useStudioStore.getState().activeEpisodeId === activeEpisodeId) useStudioStore.setState({
            activeEpisodeId: targetEpId,
            activeShotId: targetShotId,
          });
          set({
            screenwriterOpen: false,
            screenwriterOutline: null,
            screenwriterProjectId: null,
            liveReviewReport: null,
          } as Partial<T>);
          showToast(res.message);
          return targetEpId;
        }
        showToast(res.message);
        return null;
      } catch (err) {
        if (reply.active()) showToast(err instanceof Error ? err.message : "写入分集与场次失败");
        return null;
      } finally {
        if (reply.active()) set({ directorLoading: false } as Partial<T>);
      }
    },

    async proposeDirector(options) {
      const reply = captureWorkspaceReply();
      const { workspace, activeEpisodeId } = useStudioStore.getState();
      const epId = activeEpisodeId ?? workspace?.episodes[0]?.id;
      if (!workspace || !epId) return;
      const reqProjectId = workspace.project.id;
      const reqEpisodeTitle = workspace.episodes.find((e) => e.id === epId)?.title ?? "当前分集";
      const softTarget = options?.softTargetShotsPerScene ?? get().softTargetShotsPerScene;
      const seq = ++directorReqSeq;
      set({ directorLoading: true, directorApplyError: null, directorSplitError: null } as Partial<T>);
      try {
        const flushed = await flushEdits("生成拆镜提案");
        if (!reply.active() || seq !== directorReqSeq) return;
        if (!flushed.ok) {
          set({ directorApplyError: flushed.errorMessage, directorSplitError: flushed.errorMessage } as Partial<T>);
          return;
        }
        const res = await client.proposeDirectorSplit({
          ...(options?.mode === "ai" && options.facts ? { facts: options.facts } : {}),
          projectId: reqProjectId,
          episodeId: epId,
          softTargetShotsPerScene: softTarget,
          sceneDrafts: options?.sceneDrafts,
          ...(options?.mode ? { mode: options.mode } : {}),
          ...(options?.offlineOption ? { offlineOption: options.offlineOption } : {}),
        });
        if (!reply.active() || seq !== directorReqSeq) return;
        const curState = useStudioStore.getState();
        if (curState.workspace?.project.id !== reqProjectId) return;
        if (res.ok && res.proposal) {
          const boundTarget: DirectorProposalTarget = {
            projectId: res.proposal.targetProjectId || reqProjectId,
            episodeId: res.proposal.targetEpisodeId || epId,
            episodeTitle: res.proposal.targetEpisodeTitle || reqEpisodeTitle,
          };
          set({
            directorProposal: res.proposal,
            directorProposalTarget: boundTarget,
            directorApplyError: null,
            directorSplitError: null,
          } as Partial<T>);
          const curEpId = curState.activeEpisodeId ?? curState.workspace?.episodes[0]?.id;
          if (curEpId && curEpId !== boundTarget.episodeId) {
            showToast(`「${boundTarget.episodeTitle}」拆镜提案已就绪，切回该分集即可查看与采纳`);
            return;
          }
          // C01: Proposal summary is rendered inline inside DirectorProposalModal so no toast blocks the Accept button
          return;
        }
        set({ directorSplitError: res.message } as Partial<T>);
        showToast(res.message);
      } catch (err) {
        if (reply.active() && seq === directorReqSeq) {
          const msg = err instanceof Error ? err.message : "导演拆镜调用失败";
          set({ directorSplitError: msg } as Partial<T>);
          showToast(msg);
        }
      } finally {
        if (reply.active() && seq === directorReqSeq) {
          set({ directorLoading: false } as Partial<T>);
        }
      }
    },

    async applyDirector(options) {
      const reply = captureWorkspaceReply();
      const session = studioSessionToken();
      if (applyingSession === session || get().directorLoading) return false;
      const { workspace, activeEpisodeId } = useStudioStore.getState();
      const proposal = get().directorProposal;
      const storedTarget = get().directorProposalTarget;
      if (!workspace || !proposal) return false;
      const targetProjectId = storedTarget?.projectId ?? proposal.targetProjectId ?? null;
      const targetEpisodeId = storedTarget?.episodeId ?? proposal.targetEpisodeId ?? null;
      if (!targetProjectId || !targetEpisodeId) {
        set({ directorApplyError: "拆镜提案缺少目标分集信息，请重新生成后再采纳。" } as Partial<T>);
        return false;
      }
      if (workspace.project.id !== targetProjectId) {
        set({
          directorProposal: null,
          directorProposalTarget: null,
          directorApplyError: null,
        } as Partial<T>);
        showToast("当前已切换到其他作品，已拦截旧提案写入以防覆盖。");
        return false;
      }
      if (!workspace.episodes.some((e) => e.id === targetEpisodeId)) {
        set({
          directorProposal: null,
          directorProposalTarget: null,
          directorApplyError: null,
        } as Partial<T>);
        showToast("提案对应的原分集已不存在，无法采纳。");
        return false;
      }
      applyingSession = session;
      set({ directorLoading: true, directorApplyError: null } as Partial<T>);
      try {
        const flushed = await flushEdits("采纳拆镜提案");
        if (!reply.active()) return false;
        if (!flushed.ok) {
          set({ directorApplyError: flushed.errorMessage } as Partial<T>);
          return false;
        }
        const res =
          typeof client.directorApplyProposalV33 === "function"
            ? await client.directorApplyProposalV33({
                projectId: targetProjectId,
                episodeId: targetEpisodeId,
                proposal,
                allowIncompleteEnding: options?.allowIncompleteEnding,
                allowDialogueAdaptation: options?.allowDialogueAdaptation,
                allowNormalizations: options?.allowNormalizations,
                shotFieldChoices: options?.shotFieldChoices,
                characterResolutions: options?.characterResolutions,
              })
            : await client.applyDirectorProposal({
                projectId: targetProjectId,
                episodeId: targetEpisodeId,
                proposal,
                allowIncompleteEnding: options?.allowIncompleteEnding,
              });
        if (!reply.active()) return false;
        if (res.ok && res.workspace) {
          if (!reply.apply(res.workspace)) return false;
          if (useStudioStore.getState().workspace?.project.id === targetProjectId &&
              useStudioStore.getState().activeEpisodeId === activeEpisodeId) {
            const firstShot =
              res.workspace.shots.find((s) => s.episodeId === targetEpisodeId)?.id ??
              res.workspace.shots[0]?.id ??
              null;
            useStudioStore.setState({
              activeEpisodeId: targetEpisodeId,
              activeShotId: firstShot,
            });
          }
          set({
            directorProposal: null,
            directorProposalTarget: null,
            directorApplyError: null,
            lastUndoToken: res.undoToken ?? null,
            actionPolishProposal: null,
          } as Partial<T>);
          showToast(res.message);
          void get().syncDirectorUndoState();
          void get().runLiveEpisodeReview();
          return true;
        }
        // F01: Keep modal open with inline error banner at top so existing shots & draft remain safe
        set({ directorApplyError: res.message } as Partial<T>);
        return false;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "采纳拆镜提案失败";
        if (reply.active()) set({ directorApplyError: msg } as Partial<T>);
        return false;
      } finally {
        if (applyingSession === session) applyingSession = null;
        if (reply.active()) set({ directorLoading: false } as Partial<T>);
      }
    },

    async undoDirector() {
      const reply = captureWorkspaceReply();
      const { workspace } = useStudioStore.getState();
      const token = get().lastUndoToken;
      if (!workspace || !token) return;
      const res = await client.undoDirectorApply({ projectId: workspace.project.id, undoToken: token });
      if (!reply.active()) return;
      if (res.ok && res.workspace) {
        if (!reply.apply(res.workspace)) return;
        set({
          lastUndoToken: null,
          directorUndoStatus: null,
          liveReviewReport: null,
          actionPolishProposal: null,
        } as Partial<T>);
      }
      void get().syncDirectorUndoState();
      showToast(res.message);
    },

    async runLiveEpisodeReview() {
      const reply = captureWorkspaceReply();
      const read = ++reviewSeq;
      if (!(await flushEdits("原文审片")).ok || !reply.active() || read !== reviewSeq) return;
      const { workspace, activeEpisodeId } = useStudioStore.getState();
      const epId = activeEpisodeId ?? workspace?.episodes[0]?.id;
      if (!workspace || !epId) return;
      const res = await client.reviewEpisodeShots({
        projectId: workspace.project.id,
        episodeId: epId,
        softTargetShotsPerScene: get().softTargetShotsPerScene,
      });
      if (!reply.active() || read !== reviewSeq) return;
      const curState = useStudioStore.getState();
      const curEpId = curState.activeEpisodeId ?? curState.workspace?.episodes[0]?.id;
      if (res.ok && res.report && curState.workspace?.project.id === workspace.project.id && curEpId === epId) {
        set({ liveReviewReport: res.report } as Partial<T>);
      } else if (!res.ok) {
        showToast(res.message);
      }
    },

    async proposeActionPolish(shotId) {
      const reply = captureWorkspaceReply();
      if (!(await flushEdits("单镜动作精修")).ok || !reply.active()) return;
      const read = ++polishSeq;
      const { workspace } = useStudioStore.getState();
      if (!workspace) return;
      const reqProjectId = workspace.project.id;
      set({ actionPolishLoadingShotId: shotId } as Partial<T>);
      try {
        const res = await client.proposeActionPolish({ projectId: reqProjectId, shotId });
        if (!reply.active() || read !== polishSeq) return;
        const curState = useStudioStore.getState();
        if (
          res.ok &&
          res.proposal &&
          curState.workspace?.project.id === reqProjectId &&
          curState.activeShotId === shotId
        ) {
          set({ actionPolishProposal: res.proposal } as Partial<T>);
          showToast(res.message);
        } else if (!res.ok) {
          showToast(res.message);
        }
      } catch (err) {
        if (reply.active() && read === polishSeq) showToast(err instanceof Error ? err.message : "动作精修失败");
      } finally {
        if (reply.active() && read === polishSeq && get().actionPolishLoadingShotId === shotId) {
          set({ actionPolishLoadingShotId: null } as Partial<T>);
        }
      }
    },
  };
}
