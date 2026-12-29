import { useState } from "react";
import { BookOpenCheck, Layers, Wrench, X } from "lucide-react";
import type { ProjectWorkspace } from "../../../shared/types/domain";
import { DrawerShell } from "../../components/ui/OverlayShell";
import { StoryFactSelectionPanel } from "../script/StoryFactSelection";
import { AstraLocalToolsPanel } from "../storyboard/AstraLocalToolsPanel";
import { VisualSpecPanel } from "./VisualSpecPanel";
import { DirectorWorkshop } from "../study/DirectorWorkshop";
import { CreativeProgress } from "./CreativeProgress";

export type StoryGovernanceTab = "visual-spec" | "story-facts" | "astra-tools" | "creative" | "techniques";

export function StoryGovernanceDrawer({
  open,
  onClose,
  workspace,
  activeEpisodeId,
  activeShotId,
  initialTab = "visual-spec",
}: {
  open: boolean;
  onClose: () => void;
  workspace: ProjectWorkspace;
  activeEpisodeId: string | null;
  activeShotId: string | null;
  initialTab?: StoryGovernanceTab;
}) {
  const [tab, setTab] = useState<StoryGovernanceTab>(initialTab);

  return (
    <DrawerShell
      open={open}
      onClose={onClose}
      ariaLabel="视觉规范、故事事实与 Astra 本地工具"
      testId="story-governance-drawer"
      widthClass="max-w-[680px]"
    >
      <div className="flex flex-col h-full min-h-0" data-testid="story-governance-drawer">
        <div className="flex items-center justify-between gap-3 px-4 py-3 border-b border-[var(--border-subtle)] shrink-0">
          <div className="min-w-0">
            <h2 className="text-[14px] font-semibold text-[var(--text-primary)] truncate">
              故事规范与受控本地工具
            </h2>
            <p className="text-[11px] text-[var(--text-muted)] truncate">
              {workspace.project.name} · 三级视觉规范 · 跨集故事事实 · Astra 本地 FFmpeg 受控循环
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭故事规范抽屉"
            className="btn-secondary p-1.5"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 px-4 py-2 border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)] shrink-0">
          <button type="button" data-testid="story-tab-techniques" aria-pressed={tab === "techniques"} onClick={() => setTab("techniques")}
            className={tab === "techniques" ? "btn-primary text-[11px]" : "btn-secondary text-[11px]"}>导演学习与拉片</button>
          <button type="button" aria-pressed={tab === "creative"} onClick={() => setTab("creative")}
            className={tab === "creative" ? "btn-primary text-[11px]" : "btn-secondary text-[11px]"}>本集创作确认</button>
          <button
            type="button"
            data-testid="story-tab-visual-spec"
            aria-pressed={tab === "visual-spec"}
            onClick={() => setTab("visual-spec")}
            className={tab === "visual-spec" ? "btn-primary text-[11px]" : "btn-secondary text-[11px]"}
          >
            <Layers className="w-3.5 h-3.5" />
            <span>三级视觉规范</span>
          </button>
          <button
            type="button"
            data-testid="story-tab-story-facts"
            aria-pressed={tab === "story-facts"}
            onClick={() => setTab("story-facts")}
            className={tab === "story-facts" ? "btn-primary text-[11px]" : "btn-secondary text-[11px]"}
          >
            <BookOpenCheck className="w-3.5 h-3.5" />
            <span>跨集故事事实</span>
          </button>
          <button
            type="button"
            data-testid="story-tab-astra-tools"
            aria-pressed={tab === "astra-tools"}
            onClick={() => setTab("astra-tools")}
            className={tab === "astra-tools" ? "btn-primary text-[11px]" : "btn-secondary text-[11px]"}
          >
            <Wrench className="w-3.5 h-3.5" />
            <span>Astra 本地工具</span>
          </button>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto p-4">
          {open && tab === "techniques" && <DirectorWorkshop workspace={workspace} activeEpisodeId={activeEpisodeId} activeShotId={activeShotId} />}
          {open && tab === "creative" && (activeEpisodeId ?
            <CreativeProgress key={`${workspace.project.id}:${activeEpisodeId}`} workspace={workspace}
              episodeId={activeEpisodeId} activeShotId={activeShotId} /> : <p>请选择分集。</p>)}
          {tab === "visual-spec" && (
            <VisualSpecPanel
              workspace={workspace}
              activeEpisodeId={activeEpisodeId}
              activeShotId={activeShotId}
            />
          )}
          {tab === "story-facts" && (
            <StoryFactSelectionPanel workspace={workspace} activeShotId={activeShotId} />
          )}
          {tab === "astra-tools" && (
            <AstraLocalToolsPanel
              projectId={workspace.project.id}
              shotId={activeShotId ?? workspace.shots[0]?.id}
            />
          )}
        </div>
      </div>
    </DrawerShell>
  );
}
