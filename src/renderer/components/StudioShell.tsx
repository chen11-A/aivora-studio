import { captureWorkspaceReply } from "../store/studio-session";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  AlertTriangle,
  BookOpenCheck,
  CheckCircle2,
  Clock,
  Coins,
  Cpu,
  FileDiff,
  Film,
  FolderOpen,
  LayoutGrid,
  Loader2,
  Monitor,
  Moon,
  PackageCheck,
  Scissors,
  ScrollText,
  ShieldAlert,
  Sparkles,
  Sun,
  Terminal,
  Users,
  X,
} from "lucide-react";
import type { StageId } from "../../shared/types/domain";
import { getDesktopClient } from "../lib/desktop-client";
import {
  applyThemeMode,
  cycleThemeMode,
  getStoredThemeMode,
  subscribeTheme,
  type ThemeMode,
} from "../lib/theme";
import { useAiGenerationStore } from "../store/useAiGenerationStore";
import { useEditHistoryStore } from "../store/useEditHistoryStore";
import { useStudioStore } from "../store/useStudioStore";
import { EpisodeContentModeBadge } from "./ContentModeSwitch";
import { DirectorRecoveryModal } from "./DirectorRecoveryModal";
import { ExternalReturnInboxTopbarWidget } from "./ExternalReturnInboxDrawer";
import { FinOpsBudgetSandboxDrawer } from "./FinOpsBudgetSandboxPanel";
import { JianyingRoundtripDrawer } from "./JianyingRoundtripPanel";
import { StoryGovernanceDrawer } from "../features/story/StoryGovernanceDrawer";
import { McpControlModal } from "./McpControlModal";
import { StudioPlayerOverlayPortal } from "./MediaPlayerOverlay";
import { StudioTopbarProjectMenu } from "./StudioTopbarProjectMenu";
import { StudioTopbarUndoButtons } from "./StudioTopbarUndoButtons";
import { useAnimatedPresence } from "./ui/OverlayShell";
import { SlidingSegmentedControl } from "./ui/SlidingSegmentedControl";

const BASE_STAGES: Array<{ id: StageId; step: string; label: string; icon: typeof ScrollText }> = [
  { id: "script", step: "1", label: "剧本", icon: ScrollText },
  { id: "cast", step: "2", label: "角色场景", icon: Users },
  { id: "storyboard", step: "3", label: "分镜", icon: LayoutGrid },
  { id: "editor", step: "4", label: "剪辑", icon: Scissors },
];
const DELIVERY_STAGE = { id: "delivery" as StageId, step: "5", label: "交付", icon: PackageCheck };

export function StudioShell({ children }: { children: ReactNode }) {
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

  return (
    <div className="studio-shell">
      <header className="studio-topbar" data-testid="studio-topbar">
        <div className="flex items-center gap-2 min-w-0">
          {workspace ? (
            <>
              <button
                type="button"
                className="btn-secondary"
                data-testid="nav-home"
                onClick={() => void returnHome()}
                title="返回作品库"
              >
                <FolderOpen className="w-3.5 h-3.5 shrink-0" />
                <span className="hidden sm:inline">作品库</span>
              </button>
              <div className="h-4 w-px bg-[var(--border-subtle)] shrink-0 hidden sm:block" />
              <div className="hidden sm:flex items-center gap-1.5 min-w-0">
                <span className="font-semibold text-[13px] text-[var(--text-primary)] truncate">
                  {workspace.project.name}
                </span>
                <span className="text-[11px] text-[var(--text-muted)] shrink-0 hidden md:inline tabular-nums">
                  · {workspace.project.aspectRatio}
                </span>
                {currentEp && (
                  <>
                    <span className="text-[12px] text-[var(--text-muted)] truncate hidden xl:inline">
                      · {currentEp.title}
                    </span>
                    <EpisodeContentModeBadge
                      projectId={workspace.project.id}
                      episode={currentEp}
                    />
                  </>
                )}
              </div>
            </>
          ) : (
            <div className="flex items-center gap-2">
              <div className="w-7 h-7 rounded-lg bg-[var(--accent-primary-soft)] border border-[var(--accent-primary-border)] flex items-center justify-center">
                <Film className="w-4 h-4 text-[var(--accent-primary-text)]" />
              </div>
              <span className="font-semibold tracking-tight text-[14px] text-[var(--text-primary)]">
                AIVORA Studio
              </span>
              <span className="text-[11px] text-[var(--text-muted)] hidden sm:inline">
                AI 漫剧与短剧工作台
              </span>
            </div>
          )}
        </div>

        {workspace ? (
          <SlidingSegmentedControl
            ariaLabel="制作流程步骤"
            value={activeStage}
            onChange={(stage) => void setStage(stage)}
            className="justify-self-center max-w-full"
            buttonClassName="px-1.5 sm:px-3 text-[11px] sm:text-[12px]"
            options={(workspace.episodes.length >= 2 ? [...BASE_STAGES, DELIVERY_STAGE] : BASE_STAGES).map(
              ({ id, step, label, icon: Icon }) => ({
                id,
                testId: `stage-tab-${id}`,
                content: (active) => (
                  <>
                    <span
                      className={`hidden sm:flex w-4 h-4 rounded-full text-[10px] items-center justify-center font-semibold transition-colors ${
                        active
                          ? "bg-white/25 text-white"
                          : "bg-[var(--bg-elevated)] text-[var(--text-muted)]"
                      }`}
                    >
                      {step}
                    </span>
                    <Icon className="w-3.5 h-3.5 shrink-0 hidden md:inline" />
                    <span>{label}</span>
                  </>
                ),
              }),
            )}
          />
        ) : (
          <div />
        )}

        <div className="flex items-center justify-end gap-1 sm:gap-1.5 min-w-0">
          {workspace && (
            <>
              <StudioTopbarUndoButtons />
              <ExternalReturnInboxTopbarWidget
                projectId={workspace.project.id}
                episodeId={currentEp?.id ?? null}
                epShots={epShots}
              />

              <button
                type="button"
                className="btn-secondary relative"
                data-testid="btn-open-mcp-modal"
                onClick={() => setMcpOpen(true)}
                title="受控本地 MCP 协同服务（默认关闭，仅 127.0.0.1 Bearer Token 访问）"
              >
                <Terminal className={`w-3.5 h-3.5 shrink-0 ${mcpRunning ? "text-[var(--accent-success-text)]" : "text-[var(--text-secondary)]"}`} />
                <span className="hidden xl:inline">MCP</span>
                {mcpRunning && (
                  <span
                    aria-label="MCP 服务运行中"
                    className="w-2 h-2 rounded-full bg-[var(--accent-success)] aivora-icon-pop"
                  />
                )}
              </button>

              <button
                type="button"
                className="btn-secondary relative"
                data-testid="open-job-drawer"
                onClick={() => setJobDrawerOpen(!jobDrawerOpen)}
                title="查看后台生成进度与查单找回"
              >
                {isGenerating ? (
                  <Loader2 className="w-3.5 h-3.5 shrink-0 animate-spin text-[var(--accent-primary-text)]" />
                ) : (
                  <Clock className="w-3.5 h-3.5 shrink-0 text-[var(--text-secondary)]" />
                )}
                <span className="hidden xl:inline">{isGenerating ? "生成中" : "任务"}</span>
                {unknownCount > 0 && (
                  <span
                    aria-label={`${unknownCount} 个待查单任务`}
                    className="w-2 h-2 rounded-full bg-[var(--accent-amber)] aivora-icon-pop"
                  />
                )}
              </button>

              <StudioTopbarProjectMenu
                hasActiveGeneration={hasActiveGeneration}
                onExportArchive={() => void exportArchive()}
                onCleanAssets={() => void cleanUnreferencedAssets()}
              />

              {currentEp && (
                <>
                  <button
                    type="button"
                    className="btn-secondary relative"
                    data-testid="btn-open-finops-sandbox"
                    onClick={() => setFinopsOpen(true)}
                    title="FinOps 分集预算沙盘、Hard-Freeze 开关与未知文本台账核销"
                  >
                    <Coins className="w-3.5 h-3.5 shrink-0 text-[var(--accent-primary-text)]" />
                    <span className="hidden 2xl:inline">预算沙盘</span>
                  </button>
                  <button
                    type="button"
                    className="btn-secondary relative"
                    data-testid="btn-open-director-recovery"
                    onClick={() => setDirectorRecoveryOpen(true)}
                    title="导演拆镜中断核查与安全恢复"
                  >
                    <ShieldAlert
                      className={`w-3.5 h-3.5 shrink-0 ${
                        interruptedDirectorCount > 0
                          ? "text-[var(--accent-amber-text)]"
                          : "text-[var(--text-secondary)]"
                      }`}
                    />
                    <span className="hidden 2xl:inline">导演恢复</span>
                    {interruptedDirectorCount > 0 && (
                      <span
                        aria-label={`${interruptedDirectorCount} 个中断拆镜待核实`}
                        className="w-2 h-2 rounded-full bg-[var(--accent-amber)] aivora-icon-pop"
                      />
                    )}
                  </button>
                  <button
                    type="button"
                    className="btn-secondary relative"
                    data-testid="btn-open-jianying-roundtrip"
                    onClick={() => setRoundtripOpen(true)}
                    title="剪映双轨回流 Diff、出海预检、导出合规与镜头批注"
                  >
                    <FileDiff className="w-3.5 h-3.5 shrink-0 text-[var(--text-secondary)]" />
                    <span className="hidden 2xl:inline">回流质检</span>
                  </button>
                  <button
                    type="button"
                    className="btn-secondary relative"
                    data-testid="btn-open-story-governance"
                    onClick={() => setStoryGovernanceOpen(true)}
                    title="三级视觉规范、跨集故事事实与 Astra 本地受控工具"
                  >
                    <BookOpenCheck className="w-3.5 h-3.5 shrink-0 text-[var(--accent-primary-text)]" />
                    <span className="hidden 2xl:inline">故事规范</span>
                  </button>
                </>
              )}
            </>
          )}

          <button
            type="button"
            className="btn-secondary relative"
            data-testid="open-model-center"
            onClick={() => setModelCenterOpen(!modelCenterOpen)}
          >
            <Cpu className="w-3.5 h-3.5 shrink-0 text-[var(--accent-primary-text)]" />
            <span className="hidden md:inline">模型中心</span>
            {modelCenter && !hasAnyModel && (
              <span
                title="尚未配置 AI 模型"
                className="w-1.5 h-1.5 rounded-full bg-[var(--accent-amber)]"
              />
            )}
          </button>
        </div>
      </header>

      <main className="relative min-h-0 min-w-0 overflow-hidden flex flex-col">
        {mcpChangeBanner && (
          <div
            data-testid="mcp-external-change-banner"
            className="flex items-center justify-between gap-3 px-4 py-1.5 bg-[var(--accent-primary-soft)] border-b border-[var(--accent-primary-border)] text-[11px] text-[var(--text-primary)] shrink-0"
          >
            <span className="truncate">{mcpChangeBanner}</span>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => setMcpOpen(true)}
                className="underline cursor-pointer"
              >
                查看审计日志
              </button>
              <button
                type="button"
                onClick={() => setMcpChangeBanner(null)}
                className="p-0.5 rounded hover:bg-[var(--bg-hover)] cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        )}
        {saveError && (
          <div role="alert" className="aivora-attention-in flex items-center justify-between gap-3 px-4 py-2 bg-[var(--accent-danger-soft)] border-b border-[var(--accent-danger-border)] text-[var(--accent-danger-ink)] text-[12px] shrink-0">
            <div className="flex items-center gap-2 min-w-0">
              <AlertTriangle className="w-4 h-4 shrink-0 text-[var(--accent-danger-text)]" />
              <span className="truncate">{saveError}</span>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button type="button" data-testid="btn-retry-failed-saves" onClick={() => void retryFailedSaves()}
                className="aivora-pressable h-6 px-2.5 rounded-md bg-[var(--accent-danger)] text-white text-[11px] font-semibold cursor-pointer">重试保存</button>
              <button type="button" data-testid="btn-discard-failed-saves" onClick={() => void discardFailedSaves()}
                className="aivora-pressable h-6 px-2 rounded-md border border-[var(--accent-danger-border)] hover:bg-[var(--bg-hover)] text-[11px] cursor-pointer">放弃未保存修改</button>
            </div>
          </div>
        )}
        <div className="flex-1 min-h-0 min-w-0 overflow-hidden">{children}</div>
        {toastPresence.rendered && displayToast && (
          <div
            key={displayToast}
            role="status"
            aria-live="polite"
            data-state={toastPresence.state}
            className="aivora-toast fixed bottom-10 right-5 z-30 max-w-[420px] flex items-center gap-2 pl-3 pr-2 py-2 rounded-xl text-[12px]"
          >
            {toastIsError ? (
              <AlertTriangle className="w-3.5 h-3.5 text-[var(--accent-danger-text)] shrink-0 aivora-icon-pop" />
            ) : toastIsSuccess ? (
              <CheckCircle2 className="w-3.5 h-3.5 text-[var(--accent-success-text)] shrink-0 aivora-icon-pop" />
            ) : (
              <Sparkles className="w-3.5 h-3.5 text-[var(--accent-primary-text)] shrink-0 aivora-icon-pop" />
            )}
            <span className="leading-snug">{displayToast}</span>
            <button
              type="button"
              onClick={clearToast}
              aria-label="关闭提示"
              className="aivora-pressable p-1 rounded-md text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer shrink-0"
            >
              <X className="w-3 h-3" />
            </button>
          </div>
        )}
      </main>

      <footer className="studio-statusbar" data-testid="studio-statusbar">
        <div className="flex items-center gap-3 min-w-0">
          {workspace ? (
            <>
              <span key={saveState} className="flex items-center gap-1.5 shrink-0">
                {saveState === "saving" ? (
                  <>
                    <Loader2 className="w-3 h-3 animate-spin text-[var(--accent-primary-text)]" />
                    <span className="text-[var(--text-secondary)]">正在保存…</span>
                  </>
                ) : saveState === "error" ? (
                  <>
                    <AlertTriangle className="w-3 h-3 text-[var(--accent-danger-text)] aivora-icon-pop" />
                    <span className="text-[var(--accent-danger-text)]">保存异常</span>
                  </>
                ) : (
                  <>
                    <CheckCircle2 className="w-3 h-3 text-[var(--accent-success-text)] aivora-icon-pop" />
                    <span className="text-[var(--text-secondary)]">已自动保存</span>
                  </>
                )}
              </span>
              <span className="text-[var(--border-strong)] hidden sm:inline">|</span>
              <button
                type="button"
                onClick={() => void revealPath(workspace.dirPath)}
                className="truncate text-left hover:text-[var(--text-primary)] transition-colors cursor-pointer hidden sm:inline"
                title={`点击在文件夹中打开：${workspace.dirPath}`}
              >
                {workspace.dirPath}
              </button>
            </>
          ) : (
            <span className="truncate">本机离线可用 · 所有作品与密钥仅存于当前设备</span>
          )}
        </div>

        <div className="flex items-center gap-3 shrink-0">
          <button
            type="button"
            data-testid="toggle-theme-mode"
            onClick={() => applyThemeMode(cycleThemeMode(themeMode))}
            className="aivora-pressable inline-flex items-center gap-1 px-1.5 py-0.5 rounded hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
            title="切换界面外观（深色 / 浅色 / 跟随系统）"
          >
            <span key={themeMode} className="aivora-icon-pop inline-flex">
              {themeMode === "dark" ? (
                <Moon className="w-3 h-3" />
              ) : themeMode === "light" ? (
                <Sun className="w-3 h-3" />
              ) : (
                <Monitor className="w-3 h-3" />
              )}
            </span>
            <span>{themeLabel}</span>
          </button>
          {appVersion && <span className="tabular-nums">v{appVersion}</span>}
        </div>
      </footer>
      <McpControlModal
        open={mcpOpen}
        onClose={() => setMcpOpen(false)}
        onStatusChange={setMcpRunning}
      />
      {workspace && currentEp && (
        <>
          <FinOpsBudgetSandboxDrawer
            open={finopsOpen}
            onClose={() => setFinopsOpen(false)}
            projectId={workspace.project.id}
            episodeId={currentEp.id}
          />
          <DirectorRecoveryModal
            open={directorRecoveryOpen}
            onClose={() => setDirectorRecoveryOpen(false)}
            projectId={workspace.project.id}
            episodeId={currentEp.id}
            onResolved={() => {
              void getDesktopClient()
                .listInterruptedDirectorScenes({
                  projectId: workspace.project.id,
                  episodeId: currentEp.id,
                })
                .then((list) =>
                  setInterruptedDirectorCount(list.filter((item) => item.active).length),
                )
                .catch(() => undefined);
            }}
          />
          <JianyingRoundtripDrawer
            open={roundtripOpen}
            onClose={() => setRoundtripOpen(false)}
            projectId={workspace.project.id}
            episodeId={currentEp.id}
            shots={epShots}
            activeShotId={activeShotId}
          />
          <StoryGovernanceDrawer
            open={storyGovernanceOpen}
            onClose={() => setStoryGovernanceOpen(false)}
            workspace={workspace}
            activeEpisodeId={currentEp.id}
            activeShotId={activeShotId}
          />
          <StudioPlayerOverlayPortal />
        </>
      )}
    </div>
  );
}
