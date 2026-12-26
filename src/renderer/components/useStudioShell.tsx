import { captureWorkspaceReply } from "../store/studio-session";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { LayoutGrid, PackageCheck, Scissors, ScrollText, Users } from "lucide-react";
import type { StageId } from "../../shared/types/domain";
import { getDesktopClient } from "../lib/desktop-client";
import { getStoredThemeMode, subscribeTheme, type ThemeMode } from "../lib/theme";
import { useAiGenerationStore } from "../store/useAiGenerationStore";
import { useEditHistoryStore } from "../store/useEditHistoryStore";
import { useStudioStore } from "../store/useStudioStore";

import { useAnimatedPresence } from "./ui/OverlayShell";

export const BASE_STAGES: Array<{ id: StageId; step: string; label: string; icon: typeof ScrollText }> = [
  { id: "script", step: "1", label: "剧本", icon: ScrollText },
  { id: "cast", step: "2", label: "角色场景", icon: Users },
  { id: "storyboard", step: "3", label: "分镜", icon: LayoutGrid },
  { id: "editor", step: "4", label: "剪辑", icon: Scissors },
];
export const DELIVERY_STAGE = { id: "delivery" as StageId, step: "5", label: "交付", icon: PackageCheck };

export function useStudioShell({ children }: { children: ReactNode }) {
  const workspace = useStudioStore((s) => s.workspace);
  const activeStage = useStudioStore((s) => s.activeStage);
  const activeEpisodeId = useStudioStore((s) => s.activeEpisodeId);
  const activeShotId = useStudioStore((s) => s.activeShotId);
  const appVersion = useStudioStore((s) => s.appVersion);
  const saveState = useStudioStore((s) => s.saveState);
  const saveError = useStudioStore((s) => s.saveError);
  const retryFailedSaves = useStudioStore((s) => s.retryFailedSaves);
  const discardFailedSaves = useStudioStore((s) => s.discardFailedSaves);
  const toast = useStudioStore((s) => s.toast);
  const clearToast = useStudioStore((s) => s.clearToast);
  const modelCenter = useStudioStore((s) => s.modelCenter);
  const modelCenterOpen = useStudioStore((s) => s.modelCenterOpen);
  const exporting = useStudioStore((s) => s.exporting);
  const returnHome = useStudioStore((s) => s.returnHome);
  const setStage = useStudioStore((s) => s.setStage);
  const setModelCenterOpen = useStudioStore((s) => s.setModelCenterOpen);
  const exportArchive = useStudioStore((s) => s.exportArchive);
  const cleanUnreferencedAssets = useStudioStore((s) => s.cleanUnreferencedAssets);
  const revealPath = useStudioStore((s) => s.revealPath);

  const jobDrawerOpen = useAiGenerationStore((s) => s.jobDrawerOpen);
  const setJobDrawerOpen = useAiGenerationStore((s) => s.setJobDrawerOpen);
  const jobs = useAiGenerationStore((s) => s.jobs);
  const runningJob = useAiGenerationStore((s) => s.runningJob);
  const batchRunning = useAiGenerationStore((s) => Boolean(s.batchProgress?.running));
  const directorLoading = useAiGenerationStore((s) => s.directorLoading);

  const [mcpOpen, setMcpOpen] = useState(false);
  const [mcpRunning, setMcpRunning] = useState(false);
  const [mcpChangeBanner, setMcpChangeBanner] = useState<string | null>(null);
  const [finopsOpen, setFinopsOpen] = useState(false);
  const [directorRecoveryOpen, setDirectorRecoveryOpen] = useState(false);
  const [roundtripOpen, setRoundtripOpen] = useState(false);
  const [storyGovernanceOpen, setStoryGovernanceOpen] = useState(false);
  const [interruptedDirectorCount, setInterruptedDirectorCount] = useState(0);
  const [themeMode, setThemeMode] = useState<ThemeMode>(() => getStoredThemeMode());
  const lastToastRef = useRef<string | null>(null);
  if (toast) lastToastRef.current = toast;
  const displayToast = toast ?? lastToastRef.current;
  const toastPresence = useAnimatedPresence(Boolean(toast));

  const pollBatchProgress = useAiGenerationStore((s) => s.pollBatchProgress);
  const hasActiveGeneration = runningJob || batchRunning || exporting || directorLoading;

  useEffect(() => {
    if (!batchRunning) return;
    const timer = setInterval(() => void pollBatchProgress(), 1800);
    return () => clearInterval(timer);
  }, [batchRunning, pollBatchProgress]);

  useEffect(() => {
    return subscribeTheme(() => setThemeMode(getStoredThemeMode()));
  }, []);

  useEffect(() => {
    if (activeStage !== "cast" && activeStage !== "script" && activeStage !== "delivery") return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (document.querySelector('[role="dialog"]')) return;
      if (
        e.target instanceof HTMLElement &&
        (["input", "textarea", "select"].includes(e.target.tagName.toLowerCase()) ||
          e.target.isContentEditable)
      ) {
        return;
      }
      if ((e.metaKey || e.ctrlKey) && !e.altKey) {
        const key = e.key.toLowerCase();
        if (key === "z" && !e.shiftKey) {
          e.preventDefault();
          void useEditHistoryStore.getState().undo();
        } else if (key === "y" || (key === "z" && e.shiftKey)) {
          e.preventDefault();
          void useEditHistoryStore.getState().redo();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeStage]);

  useEffect(() => {
    const client = getDesktopClient();
    void client.getMcpServerStatus().then((st) => setMcpRunning(st.running)).catch(() => undefined);
    let read = 0;
    return client.onWorkspaceExternalChanged((mutatedProjectId) => {
      const cur = useStudioStore.getState().workspace;
      if (cur && cur.project.id === mutatedProjectId) {
        const reply = captureWorkspaceReply();
        const seq = ++read;
        void client.openProject(mutatedProjectId).then((fresh) => {
          if (!reply.active() || seq !== read) return;
          const changedShots = fresh.shots.filter((fs) => {
            const old = cur.shots.find((os) => os.id === fs.id);
            return !old || old.updatedAt !== fs.updatedAt;
          }).length;
          if (!reply.apply(fresh)) return;
          setMcpChangeBanner(
            changedShots > 0
              ? `外部 MCP Agent 更新了 ${changedShots} 处镜头（未保存本地草稿已受保护）`
              : "已同步外部 MCP Agent 协同修改",
          );
          useStudioStore.getState().showToast("已同步外部 MCP 协同修改", 2200);
        });
      }
    });
  }, []);

  const currentEp =
    workspace?.episodes.find((e) => e.id === activeEpisodeId) ?? workspace?.episodes[0];

  useEffect(() => {
    const projectId = workspace?.project.id;
    const episodeId = currentEp?.id;
    if (!projectId || !episodeId) {
      setInterruptedDirectorCount(0);
      return;
    }
    const client = getDesktopClient();
    if (typeof client.listInterruptedDirectorScenes !== "function") return;
    let cancelled = false;
    void client
      .listInterruptedDirectorScenes({ projectId, episodeId })
      .then((list) => {
        if (!cancelled) {
          setInterruptedDirectorCount(list.filter((item) => item.active).length);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [workspace?.project.id, currentEp?.id]);
  const epShots = useMemo(
    () =>
      workspace && currentEp
        ? workspace.shots
            .filter((s) => s.episodeId === currentEp.id)
            .sort((a, b) => a.orderIndex - b.orderIndex)
        : [],
    [workspace, currentEp],
  );
  const isGenerating = runningJob || batchRunning;
  const unknownCount = jobs.filter((j) => j.status === "unknown").length;
  const hasAnyModel = Boolean(
    modelCenter &&
      (modelCenter.providers.length > 0 ||
        modelCenter.oauthAccounts.some((a) => a.status === "connected")),
  );

  const toastIsError = Boolean(toast && /失败|异常|错误|无法|拒绝/.test(toast));
  const toastIsSuccess = Boolean(toast && /已完成|已保存|已新建|已导入|已采用|已锁定|已删除|已恢复|已撤销|已更新|已移除|已导出/.test(toast));

  const themeLabel =
    themeMode === "dark" ? "深色" : themeMode === "light" ? "浅色" : "跟随系统";
  return {
    children, workspace, activeStage, activeShotId, appVersion, saveState, saveError,
    retryFailedSaves, discardFailedSaves, clearToast, modelCenter, modelCenterOpen, returnHome,
    setStage, setModelCenterOpen, exportArchive, cleanUnreferencedAssets, revealPath,
    jobDrawerOpen, setJobDrawerOpen, mcpOpen, setMcpOpen, mcpRunning, setMcpRunning,
    mcpChangeBanner, setMcpChangeBanner, finopsOpen, setFinopsOpen, directorRecoveryOpen,
    setDirectorRecoveryOpen, roundtripOpen, setRoundtripOpen, storyGovernanceOpen,
    setStoryGovernanceOpen, interruptedDirectorCount, setInterruptedDirectorCount, themeMode,
    displayToast, toastPresence, hasActiveGeneration, currentEp, epShots, isGenerating,
    unknownCount, hasAnyModel, toastIsError, toastIsSuccess, themeLabel,
  };
}
