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
import { flushPendingSaves, useStudioStore } from "./useStudioStore";

type AiGenerationStore = StoryPipelineStateSlice &
  StoryPipelineActions & {
    jobs: Job[];
    jobDrawerOpen: boolean;
    pendingPlan: GenerationPlan | null;
    runningJob: boolean;
    oauthBusyId: OAuthProviderId | null;
    fetchingOAuthId: OAuthProviderId | null;
    oauthErrorByProvider: Partial<Record<OAuthProviderId, string>>;
    testingProviderId: string | null;
    fetchingProviderId: string | null;
    batchModalOpen: boolean;
    batchMode: BatchGenerationMode;
    batchQualityTier: "draft" | "final";
    batchOnlyUpgradeDrafts: boolean;
    pendingBatchPlan: BatchGenerationPlan | null;
    batchProgress: BatchProgressSnapshot | null;

    setJobDrawerOpen: (open: boolean) => void;
    closePendingPlan: () => void;
    refreshJobs: () => Promise<void>;

    startOAuthLogin: (providerId: OAuthProviderId) => Promise<void>;
    disconnectOAuth: (providerId: OAuthProviderId) => Promise<void>;
    updateOAuthModels: (providerId: OAuthProviderId, models: string[]) => Promise<void>;
    fetchOAuthModels: (providerId: OAuthProviderId) => Promise<string[] | null>;
    testProvider: (providerId: string) => Promise<void>;
    fetchProviderModels: (providerId: string) => Promise<void>;

    openGenerationConfirm: (
      shotId: string,
      kind: "image" | "video" | "speech",
      targetRole?: import("@shared/types/jobs").ImageTargetRole,
      qualityTier?: "draft" | "final",
    ) => Promise<void>;
    openEndFrameConfirm: (shotId: string) => Promise<void>;
    openAssetPortraitConfirm: (assetId: string) => Promise<void>;
    confirmRunPendingPlan: () => Promise<void>;
    recoverJob: (jobId: string, remoteTaskId?: string) => Promise<void>;

    openBatchModal: (mode?: BatchGenerationMode) => Promise<void>;
    closeBatchModal: () => void;
    selectBatchMode: (mode: BatchGenerationMode) => Promise<void>;
    setBatchVideoOptions: (opts: { qualityTier?: "draft" | "final"; onlyUpgradeDrafts?: boolean }) => Promise<void>;
    startBatchRun: () => Promise<void>;
    pauseBatchRun: () => Promise<void>;
    pollBatchProgress: () => Promise<void>;
  };

function showToast(message: string) {
  useStudioStore.getState().showToast(message, 3600);
}

async function flushEdits(actionLabel: string): Promise<boolean> {
  const ok = await flushPendingSaves();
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
    fetchingOAuthId: null,
    oauthErrorByProvider: {},
    testingProviderId: null,
    fetchingProviderId: null,
    batchModalOpen: false,
    batchMode: "image",
    batchQualityTier: "final",
    batchOnlyUpgradeDrafts: false,
    pendingBatchPlan: null,
    batchProgress: null,

    ...createStoryPipelineActions<AiGenerationStore>(client, set, get),

    setJobDrawerOpen(open) {
      set({ jobDrawerOpen: open });
      if (open) void get().refreshJobs();
    },

    closePendingPlan() {
      set({ pendingPlan: null });
    },

    async refreshJobs() {
      const ws = useStudioStore.getState().workspace;
      if (!ws) return;
      const jobs = await client.listProjectJobs(ws.project.id);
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

    async fetchOAuthModels(providerId) {
      set({ fetchingOAuthId: providerId });
      try {
        const res = await client.fetchOAuthModels(providerId);
        await syncModelCenter();
        showToast(res.message);
        return res.ok ? res.models : null;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "读取会员账号模型列表失败";
        showToast(msg);
        return null;
      } finally {
        set({ fetchingOAuthId: null });
      }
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

    async openGenerationConfirm(shotId, kind, targetRole, qualityTier) {
      if (!(await flushEdits("打开生成确认"))) return;
      const ws = useStudioStore.getState().workspace;
      if (!ws) return;
      const plan = await client.prepareGenerationPlan({
        projectId: ws.project.id,
        shotId,
        kind,
        ...(targetRole ? { targetRole } : {}),
        ...(qualityTier ? { qualityTier } : {}),
      });
      set({ pendingPlan: plan });
    },

    async openEndFrameConfirm(shotId) {
      await get().openGenerationConfirm(shotId, "image", "end_frame");
    },

    async openAssetPortraitConfirm(assetId) {
      if (!(await flushEdits("生成定妆候选"))) return;
      const ws = useStudioStore.getState().workspace;
      if (!ws) return;
      const plan = await client.prepareGenerationPlan({
        projectId: ws.project.id,
        shotId: "",
        assetId,
        kind: "image",
      });
      set({ pendingPlan: plan });
    },

    async confirmRunPendingPlan() {
      const plan = get().pendingPlan;
      if (!plan || !plan.canRun || get().runningJob) return;
      set({ runningJob: true, pendingPlan: null });
      showToast(`已开始后台生成「${plan.shotTitle}」，你可以继续编辑其他镜头`);
      try {
        const res = await client.confirmAndRunJob(plan);
        const freshWs = await client.openProject(plan.projectId);
        if (useStudioStore.getState().workspace?.project.id === plan.projectId) {
          useStudioStore.getState().applyIncomingWorkspace(freshWs);
        }
        await get().refreshJobs();
        showToast(res.message);
      } catch (err) {
        showToast(err instanceof Error ? err.message : "生成任务执行失败");
      } finally {
        set({ runningJob: false });
      }
    },

    async recoverJob(jobId, remoteTaskId) {
      const ws = useStudioStore.getState().workspace;
      if (!ws) return;
      const res = await client.recoverUnknownJob({ projectId: ws.project.id, jobId, remoteTaskId });
      const freshWs = await client.openProject(ws.project.id);
      useStudioStore.getState().applyIncomingWorkspace(freshWs);
      await get().refreshJobs();
      showToast(res.message);
    },

    async openBatchModal(mode = "image") {
      if (!get().batchProgress?.running) {
        set({ batchProgress: null });
      }
      set({ batchModalOpen: true, batchMode: mode });
      await get().selectBatchMode(mode);
      await get().pollBatchProgress();
    },

    closeBatchModal() {
      set({ batchModalOpen: false });
    },

    async selectBatchMode(mode) {
      if (!(await flushEdits("准备批量补齐"))) return;
      const { workspace, activeEpisodeId } = useStudioStore.getState();
      const epId = activeEpisodeId ?? workspace?.episodes[0]?.id;
      if (!get().batchProgress?.running) {
        set({ batchProgress: null });
      }
      set({ batchMode: mode });
      if (!workspace || !epId) return;
      const { batchQualityTier, batchOnlyUpgradeDrafts } = get();
      const plan = await client.prepareBatchPlan({
        projectId: workspace.project.id,
        episodeId: epId,
        mode,
        ...(mode === "video"
          ? { qualityTier: batchQualityTier, onlyUpgradeDrafts: batchOnlyUpgradeDrafts }
          : {}),
      });
      set({ pendingBatchPlan: plan });
    },

    async setBatchVideoOptions(opts) {
      const nextTier = opts.qualityTier ?? get().batchQualityTier;
      const nextUpgrade =
        opts.onlyUpgradeDrafts !== undefined ? opts.onlyUpgradeDrafts : get().batchOnlyUpgradeDrafts;
      set({
        batchQualityTier: nextUpgrade ? "final" : nextTier,
        batchOnlyUpgradeDrafts: nextUpgrade,
      });
      if (get().batchMode === "video") {
        await get().selectBatchMode("video");
      }
    },

    async startBatchRun() {
      const plan = get().pendingBatchPlan;
      if (!plan || !plan.canRun) return;
      try {
        const snap = await client.startBatchRun(plan);
        set({ batchProgress: snap });
        showToast(`已启动批量补齐（共 ${snap.totalCount} 镜，并发 2 路）`);
      } catch (err) {
        showToast(err instanceof Error ? err.message : "启动批量生成失败");
      }
    },

    async pauseBatchRun() {
      const ws = useStudioStore.getState().workspace;
      if (!ws) return;
      const res = await client.pauseBatchRun(ws.project.id);
      await get().pollBatchProgress();
      showToast(res.message);
    },

    async pollBatchProgress() {
      const ws = useStudioStore.getState().workspace;
      if (!ws) return;
      const prevRunning = get().batchProgress?.running ?? false;
      const snap = await client.getBatchProgress(ws.project.id);
      set({ batchProgress: snap && (snap.running || prevRunning) ? snap : null });
      if (snap && (snap.running || prevRunning)) {
        const freshWs = await client.openProject(ws.project.id);
        useStudioStore.getState().applyIncomingWorkspace(freshWs);
        await get().refreshJobs();
      }
    },
  };
});
