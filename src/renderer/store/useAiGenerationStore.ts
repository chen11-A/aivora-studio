import { create } from "zustand";
import type { Job } from "@shared/types/domain";
import type {
  BatchGenerationMode,
  BatchGenerationPlan,
  BatchProgressSnapshot,
  GenerationPlan,
} from "@shared/types/jobs";
import type { OAuthProviderId } from "@shared/types/provider";
import { getDesktopClient } from "../lib/desktop-client";
import {
  createStoryPipelineActions,
  type StoryPipelineActions,
  type StoryPipelineStateSlice,
} from "./story-pipeline-actions";
import { prepareFlowHandoff } from "./prepare-flow-handoff";
import { isCurrentStudioSession, onStudioSessionReset, studioSessionToken } from "./studio-session";
import { flushPendingSaves, useStudioStore } from "./useStudioStore";

type AiGenerationStore = StoryPipelineStateSlice &
  StoryPipelineActions & {
    jobs: Job[];
    jobDrawerOpen: boolean;
    pendingPlan: GenerationPlan | null;
    runningJob: boolean;
    oauthBusyId: OAuthProviderId | null;
    oauthErrorByProvider: Partial<Record<OAuthProviderId, string>>;
    testingProviderId: string | null;
    fetchingProviderId: string | null;
    batchModalOpen: boolean;
    batchMode: BatchGenerationMode;
    batchQualityTier: "draft" | "final" | "shot";
    batchOnlyUpgradeDrafts: boolean;
    pendingBatchPlan: BatchGenerationPlan | null;
    batchProgress: BatchProgressSnapshot | null;

    setJobDrawerOpen: (open: boolean) => void;
    closePendingPlan: () => void;
    refreshJobs: () => Promise<void>;

    startOAuthLogin: (providerId: OAuthProviderId) => Promise<void>;
    disconnectOAuth: (providerId: OAuthProviderId) => Promise<void>;
    updateOAuthModels: (providerId: OAuthProviderId, models: string[]) => Promise<void>;
    testProvider: (providerId: string) => Promise<void>;
    fetchProviderModels: (providerId: string) => Promise<void>;

    openGenerationConfirm: (
      shotId: string,
      kind: "image" | "video" | "speech",
      targetRole?: import("@shared/types/jobs").ImageTargetRole,
      qualityTier?: "draft" | "final",
      options?: { flowExportOnly: true },
    ) => Promise<void>;
    openEndFrameConfirm: (shotId: string) => Promise<void>;
    openAssetPortraitConfirm: (assetId: string) => Promise<void>;
    confirmRunPendingPlan: (regenerateForJobId?: string) => Promise<void>;
    recoverJob: (jobId: string, remoteTaskId?: string) => Promise<void>;

    openBatchModal: (mode?: BatchGenerationMode) => Promise<void>;
    openSelectedRework: (episodeId: string, shotIds: string[]) => Promise<void>;
    closeBatchModal: () => void;
    selectBatchMode: (mode: BatchGenerationMode, shotIds?: string[]) => Promise<void>;
    setBatchVideoOptions: (opts: { qualityTier?: "draft" | "final" | "shot"; onlyUpgradeDrafts?: boolean }) => Promise<void>;
    startBatchRun: () => Promise<void>;
    pauseBatchRun: () => Promise<void>;
    pollBatchProgress: () => Promise<void>;
  };

function showToast(message: string) {
  useStudioStore.getState().showToast(message, 3600);
}

async function flushEdits(actionLabel: string): Promise<boolean> {
  const session = studioSessionToken();
  const ok = await flushPendingSaves();
  if (session !== studioSessionToken()) return false;
  if (!ok) {
    useStudioStore.setState({ saveState: "error" });
    showToast(`本地保存失败，已拦截「${actionLabel}」以防使用旧参数，请先重试保存。`);
  }
  return ok;
}

async function syncModelCenter() {
  const mc = await getDesktopClient().getModelCenter();
  useStudioStore.setState({ modelCenter: mc });
}

export const useAiGenerationStore = create<AiGenerationStore>((set, get) => {
  const client = getDesktopClient();
  let batchPreparationSequence = 0;
  let singlePreparationSequence = 0;
  let pendingPlanSession: number | null = null;
  let pendingBatchSession: number | null = null;
  let jobsRead = 0, progressRead = 0;
  onStudioSessionReset(() => {
    ++singlePreparationSequence;
    ++batchPreparationSequence;
    pendingPlanSession = pendingBatchSession = null;
    set({
      jobs: [], jobDrawerOpen: false, pendingPlan: null, runningJob: false,
      batchModalOpen: false, pendingBatchPlan: null, batchProgress: null,
      directorLoading: false, directorProposal: null, directorProposalTarget: null,
      directorApplyError: null, directorSplitError: null, directorUndoStatus: null, lastUndoToken: null,
      screenwriterOpen: false, screenwriterProjectId: null, screenwriterOutline: null, liveReviewReport: null,
      actionPolishLoadingShotId: null, actionPolishProposal: null,
    });
  });

  return {
    jobs: [],
    jobDrawerOpen: false,
    pendingPlan: null,
    runningJob: false,
    directorLoading: false,
    directorProposal: null,
    directorProposalTarget: null,
    directorApplyError: null,
    directorSplitError: null,
    softTargetShotsPerScene: 16,
    screenwriterOpen: false,
    screenwriterProjectId: null,
    screenwriterOutline: null,
    liveReviewReport: null,
    actionPolishLoadingShotId: null,
    actionPolishProposal: null,
    lastUndoToken: null,
    oauthBusyId: null,
    oauthErrorByProvider: {},
    testingProviderId: null,
    fetchingProviderId: null,
    batchModalOpen: false,
    batchMode: "image",
    batchQualityTier: "shot",
    batchOnlyUpgradeDrafts: false,
    pendingBatchPlan: null,
    batchProgress: null,

    ...createStoryPipelineActions<AiGenerationStore>(client, set, get),

    setJobDrawerOpen(open) {
      set({ jobDrawerOpen: open });
      if (open) void get().refreshJobs();
    },

    closePendingPlan() {
      singlePreparationSequence++;
      pendingPlanSession = null;
      set({ pendingPlan: null });
    },

    async refreshJobs() {
      const ws = useStudioStore.getState().workspace;
      if (!ws) return;
      const session = studioSessionToken();
      const read = ++jobsRead;
      const jobs = await client.listProjectJobs(ws.project.id);
      if (read !== jobsRead || !isCurrentStudioSession(session, ws.project.id)) return;
      set({ jobs });
    },

    async startOAuthLogin(providerId) {
      set((s) => {
        const nextErr = { ...s.oauthErrorByProvider };
        delete nextErr[providerId];
        return { oauthBusyId: providerId, oauthErrorByProvider: nextErr };
      });
      try {
        const res = await client.oauthStartLogin(providerId);
        await syncModelCenter();
        set((s) => {
          const nextErr = { ...s.oauthErrorByProvider };
          if (res.ok) delete nextErr[providerId];
          else nextErr[providerId] = res.message;
          return { oauthErrorByProvider: nextErr };
        });
        showToast(res.message);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "网页账号登录失败";
        set((s) => ({ oauthErrorByProvider: { ...s.oauthErrorByProvider, [providerId]: msg } }));
        showToast(msg);
      } finally {
        set({ oauthBusyId: null });
      }
    },

    async disconnectOAuth(providerId) {
      const res = await client.oauthDisconnect(providerId);
      set((s) => {
        const nextErr = { ...s.oauthErrorByProvider };
        delete nextErr[providerId];
        return { oauthErrorByProvider: nextErr };
      });
      await syncModelCenter();
      showToast(res.message);
    },

    async updateOAuthModels(providerId, models) {
      const mc = await client.updateOAuthModels({ providerId, models });
      useStudioStore.setState({ modelCenter: mc });
      showToast("已更新会员账号自定义模型列表");
    },

    async testProvider(providerId) {
      set({ testingProviderId: providerId });
      try {
        const res = await client.testProviderConnection(providerId);
        await syncModelCenter();
        showToast(res.message);
      } finally {
        set({ testingProviderId: null });
      }
    },

    async fetchProviderModels(providerId) {
      set({ fetchingProviderId: providerId });
      try {
        const res = await client.fetchProviderModels(providerId);
        await syncModelCenter();
        showToast(res.message);
      } finally {
        set({ fetchingProviderId: null });
      }
    },

    async openGenerationConfirm(shotId, kind, targetRole, qualityTier, options) {
      const before = useStudioStore.getState().workspace;
      const session = studioSessionToken(), sequence = ++singlePreparationSequence;
      pendingPlanSession = null;
      set({ pendingPlan: null });
      if (!before) return;
      if (options?.flowExportOnly) {
        if (kind !== "video" || targetRole || qualityTier) return;
        return prepareFlowHandoff(shotId,
          () => isCurrentStudioSession(session, before.project.id) && sequence === singlePreparationSequence,
          (plan) => set({ pendingPlan: plan }));
      }
      if (!(await flushEdits("打开生成确认"))) return;
      if (!isCurrentStudioSession(session, before.project.id) || sequence !== singlePreparationSequence) return;
      const ws = useStudioStore.getState().workspace;
      if (!ws) return;
      const plan = await client.prepareGenerationPlan({
        projectId: ws.project.id,
        shotId,
        kind,
        ...(targetRole ? { targetRole } : {}),
        ...(qualityTier ? { qualityTier } : {}),
      });
      if (!isCurrentStudioSession(session, ws.project.id) || sequence !== singlePreparationSequence) return;
      pendingPlanSession = session;
      set({ pendingPlan: plan });
    },

    async openEndFrameConfirm(shotId) {
      await get().openGenerationConfirm(shotId, "image", "end_frame");
    },

    async openAssetPortraitConfirm(assetId) {
      const before = useStudioStore.getState().workspace;
      const session = studioSessionToken(), sequence = ++singlePreparationSequence;
      pendingPlanSession = null;
      set({ pendingPlan: null });
      if (!before) return;
      if (!(await flushEdits("生成定妆候选"))) return;
      if (!isCurrentStudioSession(session, before.project.id) || sequence !== singlePreparationSequence) return;
      const ws = useStudioStore.getState().workspace;
      if (!ws) return;
      const plan = await client.prepareGenerationPlan({
        projectId: ws.project.id,
        shotId: "",
        assetId,
        kind: "image",
      });
      if (!isCurrentStudioSession(session, ws.project.id) || sequence !== singlePreparationSequence) return;
      pendingPlanSession = session;
      set({ pendingPlan: plan });
    },

    async confirmRunPendingPlan(regenerateForJobId) {
      const plan = get().pendingPlan;
      if (!plan || plan.flowExportOnly || !plan.canRun || get().runningJob) return;
      if (pendingPlanSession === null || !isCurrentStudioSession(pendingPlanSession, plan.projectId)) { set({ pendingPlan: null }); return; }
      const session = studioSessionToken();
      if (!(await flushEdits("确认生成")) || get().pendingPlan !== plan || get().runningJob ||
          !isCurrentStudioSession(session, plan.projectId)) return;
      pendingPlanSession = null;
      set({ runningJob: true, pendingPlan: null });
      showToast(`已开始后台生成「${plan.shotTitle}」，你可以继续编辑其他镜头`);
      try {
        const res = await client.confirmAndRunJob(regenerateForJobId ? { ...plan, regenerateForJobId } : plan);
        if (!isCurrentStudioSession(session, plan.projectId)) return;
        const freshWs = await client.openProject(plan.projectId);
        if (isCurrentStudioSession(session, plan.projectId)) {
          useStudioStore.getState().applyIncomingWorkspace(freshWs);
        }
        if (isCurrentStudioSession(session, plan.projectId)) await get().refreshJobs();
        if (isCurrentStudioSession(session, plan.projectId)) showToast(res.message);
      } catch (err) {
        if (isCurrentStudioSession(session, plan.projectId)) showToast(err instanceof Error ? err.message : "生成任务执行失败");
      } finally {
        if (isCurrentStudioSession(session, plan.projectId)) set({ runningJob: false });
      }
    },

    async recoverJob(jobId, remoteTaskId) {
      const ws = useStudioStore.getState().workspace;
      if (!ws) return;
      const session = studioSessionToken();
      const res = await client.recoverUnknownJob({ projectId: ws.project.id, jobId, remoteTaskId });
      if (!isCurrentStudioSession(session, ws.project.id)) return;
      const freshWs = await client.openProject(ws.project.id);
      if (!isCurrentStudioSession(session, ws.project.id)) return;
      useStudioStore.getState().applyIncomingWorkspace(freshWs);
      await get().refreshJobs();
      if (isCurrentStudioSession(session, ws.project.id)) showToast(res.message);
    },

    async openBatchModal(mode = "image") {
      const session = studioSessionToken();
      if (!get().batchProgress?.running) {
        set({ batchProgress: null });
      }
      set({ batchModalOpen: true, batchMode: mode, batchQualityTier: "shot", batchOnlyUpgradeDrafts: false });
      await get().selectBatchMode(mode);
      if (session === studioSessionToken() && get().batchModalOpen) await get().pollBatchProgress();
    },

    async openSelectedRework(episodeId, shotIds) {
      const workspace = useStudioStore.getState().workspace, session = studioSessionToken(), sequence = ++batchPreparationSequence;
      if (!workspace || !shotIds.length) return;
      pendingBatchSession = null;
      set({ batchModalOpen: true, batchMode: "image", pendingBatchPlan: null });
      if (!(await flushEdits("准备所选镜头候选")) || !isCurrentStudioSession(session, workspace.project.id)) return;
      try {
        const plan = await client.prepareBatchPlan({ projectId: workspace.project.id, episodeId, mode: "image", shotIds, forceCandidates: true });
        if (sequence !== batchPreparationSequence || !isCurrentStudioSession(session, workspace.project.id)) return;
        pendingBatchSession = session;
        set({ pendingBatchPlan: plan });
      } catch (error) {
        if (sequence === batchPreparationSequence && isCurrentStudioSession(session, workspace.project.id)) {
          set({ batchModalOpen: false });
          showToast(error instanceof Error ? error.message : "所选镜头候选计划准备失败");
        }
      }
    },

    closeBatchModal() {
      batchPreparationSequence++;
      pendingBatchSession = null;
      set({ batchModalOpen: false, pendingBatchPlan: null });
    },

    async selectBatchMode(mode, shotIds) {
      const sequence = ++batchPreparationSequence;
      const before = useStudioStore.getState().workspace, session = studioSessionToken();
      pendingBatchSession = null;
      const source = get().pendingBatchPlan;
      set({ batchMode: mode, pendingBatchPlan: null });
      if (!before) return;
      if (shotIds && (!source?.inspectOnly || source.mode !== mode || source.projectId !== before.project.id ||
          source.episodeId !== (useStudioStore.getState().activeEpisodeId ?? before.episodes[0]?.id))) return;
      if (shotIds && !(await flushEdits("准备所选订单"))) return;
      if (sequence !== batchPreparationSequence || !isCurrentStudioSession(session, before.project.id)) return;
      const { workspace, activeEpisodeId } = useStudioStore.getState();
      const epId = activeEpisodeId ?? workspace?.episodes[0]?.id;
      if (!get().batchProgress?.running) {
        set({ batchProgress: null });
      }
      if (!workspace || !epId) return;
      const { batchQualityTier, batchOnlyUpgradeDrafts } = get();
      if (shotIds && epId !== source?.episodeId) return;
      const plan = await client.prepareBatchPlan({
        shotIds, projectId: workspace.project.id,
        episodeId: epId,
        mode,
        ...(mode === "video"
          ? { qualityTier: batchQualityTier === "shot" ? undefined : batchQualityTier, onlyUpgradeDrafts: batchOnlyUpgradeDrafts }
          : {}),
      }).catch(error => {
        if (sequence === batchPreparationSequence && isCurrentStudioSession(session, workspace.project.id))
          showToast(error instanceof Error ? error.message : "制作单读取失败，请重新打开。");
        return null;
      });
      const current = get();
      if (plan && sequence === batchPreparationSequence && current.batchMode === mode && current.batchQualityTier === batchQualityTier && current.batchOnlyUpgradeDrafts === batchOnlyUpgradeDrafts && isCurrentStudioSession(session, workspace.project.id) && useStudioStore.getState().activeEpisodeId === activeEpisodeId) {
        pendingBatchSession = session;
        set({ pendingBatchPlan: plan });
      }
    },

    async setBatchVideoOptions(opts) {
      const nextTier = opts.qualityTier ?? get().batchQualityTier;
      const nextUpgrade =
        opts.onlyUpgradeDrafts !== undefined ? opts.onlyUpgradeDrafts : get().batchOnlyUpgradeDrafts;
      set({
        batchQualityTier: nextUpgrade ? "final" : opts.qualityTier ?? (get().batchOnlyUpgradeDrafts ? "shot" : nextTier),
        batchOnlyUpgradeDrafts: nextUpgrade,
        pendingBatchPlan: null,
      });
      if (get().batchMode === "video") {
        await get().selectBatchMode("video");
      }
    },

    async startBatchRun() {
      const plan = get().pendingBatchPlan;
      if (!plan || !plan.canRun || !plan.selectedShotIds?.length || plan.inspectOnly) return;
      const sameEpisode = () => {
        const { activeEpisodeId, workspace } = useStudioStore.getState();
        return (activeEpisodeId ?? workspace?.episodes[0]?.id) === plan.episodeId;
      };
      if (!sameEpisode()) { set({ pendingBatchPlan: null }); return; }
      if (pendingBatchSession === null || !isCurrentStudioSession(pendingBatchSession, plan.projectId)) { set({ pendingBatchPlan: null }); return; }
      const session = pendingBatchSession;
      if (!(await flushEdits("确认批量生成")) || get().pendingBatchPlan !== plan ||
          pendingBatchSession !== session || !sameEpisode() || !isCurrentStudioSession(session, plan.projectId)) return;
      pendingBatchSession = null;
      try {
        const snap = await client.startBatchRun(plan);
        if (!isCurrentStudioSession(session, plan.projectId)) return;
        ++progressRead;
        set({ batchProgress: snap });
        showToast(`已启动批量补齐（共 ${snap.totalCount} 镜，并发 2 路）`);
      } catch (err) {
        if (!isCurrentStudioSession(session, plan.projectId)) return;
        if (get().pendingBatchPlan === plan) set({ pendingBatchPlan: null });
        showToast(err instanceof Error ? err.message : "启动批量生成失败");
      }
    },

    async pauseBatchRun() {
      const ws = useStudioStore.getState().workspace;
      if (!ws) return;
      const session = studioSessionToken();
      const res = await client.pauseBatchRun(ws.project.id);
      if (!isCurrentStudioSession(session, ws.project.id)) return;
      await get().pollBatchProgress();
      if (isCurrentStudioSession(session, ws.project.id)) showToast(res.message);
    },

    async pollBatchProgress() {
      const ws = useStudioStore.getState().workspace;
      if (!ws) return;
      const session = studioSessionToken();
      const prevRunning = get().batchProgress?.running ?? false;
      const read = ++progressRead;
      const snap = await client.getBatchProgress(ws.project.id);
      if (read !== progressRead || !isCurrentStudioSession(session, ws.project.id)) return;
      set({ batchProgress: snap && (snap.running || prevRunning) ? snap : null });
      if (snap && (snap.running || prevRunning)) {
        const freshWs = await client.openProject(ws.project.id);
        if (read !== progressRead || !isCurrentStudioSession(session, ws.project.id)) return;
        useStudioStore.getState().applyIncomingWorkspace(freshWs);
        await get().refreshJobs();
      }
    },
  };
});
