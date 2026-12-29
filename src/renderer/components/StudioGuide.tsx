import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, ChevronRight, ListChecks } from "lucide-react";
import { evaluateEpisodeExportReadiness } from "@shared/media-selection";
import { deterministicDigestHex } from "@shared/studio-truth";
import type { ProjectWorkspace, StageId } from "@shared/types/domain";
import { useStudioStore } from "../store/useStudioStore";
import { useAiGenerationStore } from "../store/useAiGenerationStore";
import { navigateGuide, returnToOrigin, useTaskNavigation } from "../store/task-navigation";
import { DrawerShell } from "./ui/OverlayShell";
import { BASE_STAGES, DELIVERY_STAGE } from "./useStudioShell";

// This preference only changes navigation chrome. Stages, unsaved fields, approvals,
// timeline and selection stay mounted under the same workspace and session.
export function useGuidedView(ws: ProjectWorkspace | null) {
  const key = ws ? "aivora.guide.v1." + deterministicDigestHex(JSON.stringify([ws.project.id, ws.dirPath])) : "";
  const [enabled, setEnabled] = useState(() => {
    try { return Boolean(key && localStorage.getItem(key) === "guided"); } catch { return false; }
  });
  function toggle() {
    setEnabled(!enabled);
    try { localStorage.setItem(key, enabled ? "pro" : "guided"); } catch { /* session only */ }
  }
  return { enabled, toggle };
}

export function ViewControls({ enabled, toggle }: ReturnType<typeof useGuidedView>) {
  const back = useTaskNavigation(s => s.back);
  return (
    <div className="flex gap-2 items-center shrink-0">
      {back && <button type="button" data-testid="return-task-origin" className="inline-flex items-center text-[var(--accent-primary-text)]"
        onClick={() => void returnToOrigin()}><ArrowLeft className="size-3" />{back.fromJobs ? "返回任务" : "返回原处"}</button>}
      <button type="button" data-testid="toggle-guided-view" className="font-medium hover:underline"
        title="仅切换导航，保留当前画面、选区和草稿" onClick={toggle}>
        {enabled ? "切换专业视图" : "切换引导视图"}
      </button>
    </div>
  );
}

export function guideSummary(ws: ProjectWorkspace, episodeId: string | null) {
  const episode = ws.episodes.find(e => e.id === episodeId);
  const state = evaluateEpisodeExportReadiness(ws, episodeId);
  const visual = state.missingVisualShots[0];
  const next: StageId = !episode || !state.totalShots || state.formalBlockingIssues.some(i => i.shotId === "__script_stale__")
    ? "script" : visual ? "storyboard" : "editor";
  const notes = {
    script: !episode?.scriptText.trim() ? "填写剧本，或整理已有素材" : "核对分镜与现稿，确认角色和故事走向",
    cast: "复用或导入角色、场景和道具，按需锁定参考",
    storyboard: visual ? "补画面 · " + visual.title : "复核候选、声音和镜头衔接",
    editor: "连看整场，核对声音、字幕和交付条件",
    delivery: "多集逐项核对输出设置及审片记录",
  };
  return { state, next, notes, episode, visual };
}

export function StudioGuide({ workspace }: { workspace: ProjectWorkspace }) {
  const [open, setOpen] = useState(false);
  const episodeId = useStudioStore(s => s.activeEpisodeId);
  const stage = useStudioStore(s => s.activeStage);
  const activeShotId = useStudioStore(s => s.activeShotId);
  const { state, next, notes, episode, visual } = useMemo(() => guideSummary(workspace, episodeId), [workspace, episodeId]);
  const stages = workspace.episodes.length >= 2 ? [...BASE_STAGES, DELIVERY_STAGE] : BASE_STAGES;
  async function visit(id: StageId) {
    const shotId = id === "storyboard" && visual ? visual.id : activeShotId;
    if (id === stage && shotId === activeShotId) { setOpen(false); return; }
    if (await navigateGuide({ projectId: workspace.project.id, episodeId, stage: id, shotId })) setOpen(false);
  }
  return (
    <div className="flex items-center gap-2 min-w-0">
      <button type="button" data-testid="open-studio-guide" className="btn-secondary" onClick={() => setOpen(true)}>
        <ListChecks className="size-4" />引导 · {stages.find(s => s.id === stage)?.label}
      </button>
      <button type="button" data-testid="guide-next" className="btn-primary max-w-52" title={notes[next]}
        onClick={() => next === stage && !(next === "storyboard" && visual && activeShotId !== visual.id) ? setOpen(true) : void visit(next)}>
        <span className="truncate">{next === stage && !(next === "storyboard" && visual && activeShotId !== visual.id) ? "查看步骤" : notes[next]}</span>
        <ChevronRight className="size-3" />
      </button>
      <DrawerShell open={open} onClose={() => setOpen(false)} ariaLabel="本集制作引导" testId="studio-guide">
        <div className="panel-scroll p-4 space-y-3 text-[13px]">
          <div className="flex items-center justify-between gap-2">
            <h2 className="font-semibold truncate">{episode?.title ?? workspace.project.name}</h2>
            <button type="button" className="btn-secondary" onClick={() => setOpen(false)}>继续编辑</button>
          </div>
          <p>已选画面 {state.visualReadyCount}/{state.totalShots} · 字幕 {state.subtitleCount} · 配音 {state.speechCount}</p>
          <p>建议先做 · {notes[next]}</p>
          {stages.map(({ id, label, step }) => (
            <button className="w-full text-left p-3 rounded-lg bg-[var(--bg-inset)] hover:bg-[var(--bg-hover)]"
              type="button" key={id} data-testid={"guide-stage-" + id} onClick={() => void visit(id)}>
              <strong>{step}{"\u3000"}{label}{stage === id ? " · 当前页" : ""}</strong>
              <div className="text-[var(--text-secondary)] mt-1">{notes[id]}</div>
            </button>
          ))}
          <p className="text-[12px] text-[var(--text-secondary)]">这里只导航，不下单。可从模型中心查看作品预算与账本。更换模型、素材或时长后，请重新核对审批和计费来源。</p>
        </div>
      </DrawerShell>
    </div>
  );
}

export function useCostNotice(workspace: ProjectWorkspace | null) {
  const routing = useStudioStore(s => s.modelCenter?.routingRevision);
  const showToast = useStudioStore(s => s.showToast);
  const plan = useAiGenerationStore(s => s.pendingPlan);
  const previous = useRef<{ key: string; amount: number; model: string } | null>(null);
  useEffect(() => {
    if (!workspace || !routing) return;
    const key = "aivora.route.notice.v1." + deterministicDigestHex(JSON.stringify([workspace.project.id, workspace.dirPath]));
    try {
      const previousRevision = localStorage.getItem(key);
      if (previousRevision && previousRevision !== deterministicDigestHex(routing)) showToast("模型分配有变动，请重新核对执行方和费用。");
      localStorage.setItem(key, deterministicDigestHex(routing));
    } catch { /* unavailable preferences do not block editing */ }
  }, [routing, workspace?.project.id, workspace?.dirPath, showToast]);
  useEffect(() => {
    if (!plan?.outbound || plan.projectId !== workspace?.project.id || plan.flowExportOnly) return;
    const key = JSON.stringify([plan.projectId, plan.assetId ?? plan.shotId, plan.kind]);
    const amount = plan.outbound.quotedCents;
    if (previous.current?.key === key && (previous.current.amount !== amount || previous.current.model !== plan.modelId))
      showToast("本次模型或估价有变动，确认前请重新核对。");
    previous.current = { key, amount, model: plan.modelId };
  }, [plan, workspace?.project.id, showToast]);
}
