import { useState } from "react";
import { CloudUpload, Loader2 } from "lucide-react";
import type { Asset } from "@shared/types/domain";
import type { SceneSpatialWorld } from "@shared/types/spatial-stage";
import type { PrepareSceneSpatialWorldResult } from "@shared/types/spatial-stage-ipc";
import { getDesktopClient } from "../../lib/desktop-client";
import { isCurrentStudioSession, studioSessionToken, useStudioStore } from "../../store/useStudioStore";

type Props = {
  projectId: string;
  asset: Asset;
  disabled: boolean;
  onBusyChange: (busy: boolean) => void;
  onGenerated: (world: SceneSpatialWorld) => void;
};

/**
 * 方案 2：模型中心「3D 空间」路由一键云端生成。
 * - 真深度浮雕：fal.ai Depth Anything V2 → depth_mesh（真深度位移）
 * - 3D 主体：fal TRELLIS / Tripo3D / 腾讯混元 3D → .glb（外圈自动补原图天空环幕）
 * 每次点击只提交一次计费任务；状态未知时提示到供应商控制台核对，不自动重试。
 */
export function SpatialWorldCloudPanel(props: Props) {
  const { projectId, asset, disabled, onBusyChange, onGenerated } = props;
  const showToast = useStudioStore((s) => s.showToast);
  const modelCenter = useStudioStore((s) => s.modelCenter);
  const [running, setRunning] = useState<"depth" | "mesh" | null>(null);
  const [pending, setPending] = useState<(PrepareSceneSpatialWorldResult & { mode: "depth" | "mesh" }) | null>(null);

  const binding = modelCenter?.routing.spatial3d ?? null;
  const provider = binding
    ? modelCenter?.providers.find((p) => p.id === binding.sourceId && p.enabled) ?? null
    : null;
  const routeLabel = provider && binding ? `${provider.name} · ${binding.modelId}` : null;
  const routeReady = Boolean(provider && binding && provider.hasSecret);
  const depthSupported = provider?.protocol === "fal-3d";
  const hasSceneImage = Boolean(asset.mediaPath);

  async function run(mode: "depth" | "mesh") {
    if (running) return;
    const session = studioSessionToken();
    setPending(null);
    setRunning(mode);
    onBusyChange(true);
    try {
      const plan = await getDesktopClient().prepareSceneSpatialWorld({ projectId, assetId: asset.id, mode });
      if (!isCurrentStudioSession(session, projectId)) return;
      if (plan.ok && plan.approvalId) setPending({ ...plan, mode });
      else showToast(plan.message, 6500);
    } catch (err) { if (isCurrentStudioSession(session, projectId)) showToast(`准备云端 3D 失败：${err instanceof Error ? err.message : String(err)}`, 5200); }
    finally { setRunning(null); onBusyChange(false); }
  }

  async function confirmPending() {
    const plan = pending;
    if (!plan?.approvalId || running) return;
    const session = studioSessionToken();
    setPending(null);
    setRunning(plan.mode);
    onBusyChange(true);
    try {
      const res = await getDesktopClient().generateSceneSpatialWorld({ projectId, assetId: asset.id, mode: plan.mode, approvalId: plan.approvalId });
      if (!isCurrentStudioSession(session, projectId)) return;
      if (res.ok && res.workspace?.project.id === projectId) {
        useStudioStore.getState().applyIncomingWorkspace(res.workspace);
        const refreshed = res.workspace.assets.find((a) => a.id === asset.id);
        if (refreshed?.spatialWorld && !res.candidateOnly) onGenerated(refreshed.spatialWorld);
      }
      showToast(res.message, res.ok ? 4200 : 6500);
    } catch (err) {
      if (isCurrentStudioSession(session, projectId)) showToast(`云端 3D 生成失败：${err instanceof Error ? err.message : String(err)}`, 5200);
    } finally {
      setRunning(null);
      onBusyChange(false);
    }
  }

  const btn =
    "aivora-pressable h-7 px-2.5 rounded-md bg-[var(--bg-surface)] hover:bg-[var(--bg-hover)] border border-[var(--border-subtle)] text-[11px] text-[var(--accent-primary-text)] inline-flex items-center gap-1 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed";

  return (
    <div
      data-testid="scene-world-cloud-panel"
      className="rounded-lg bg-[var(--bg-inset)] border border-[var(--border-subtle)] p-3 flex flex-col gap-2 text-[11px]"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium text-[var(--text-primary)] inline-flex items-center gap-1.5">
          <CloudUpload className="w-3.5 h-3.5 text-[var(--accent-primary-text)]" />
          <span>云端一键生成 3D 空间</span>
        </span>
        <span data-testid="scene-world-cloud-route" className="text-[10px] text-[var(--text-muted)] truncate">
          {routeLabel ? `路由：${routeLabel}` : "未绑定「3D 空间」路由"}
        </span>
      </div>
      {pending && <div data-testid="spatial-world-confirm" className="rounded border border-[var(--accent-primary-border)] p-2 space-y-1">
        <div>实际模型：{pending.providerLabel} · {pending.modelId}</div>
        <div>预估费用：${((pending.quotedCents ?? 0) / 100).toFixed(2)}（以实际账单为准）</div>
        <div>源图摘要：{pending.sourceSha256?.slice(0, 16)}</div>
        <button type="button" disabled={disabled || !!running} className={btn} onClick={() => void confirmPending()}>确认提交</button>{" "}
        <button type="button" className={btn} onClick={() => setPending(null)}>取消</button>
      </div>}
      {(asset.spatialWorld?.candidates ?? []).map((candidate) => <div key={`${candidate.mediaPath}-${candidate.createdAt}`} className="rounded border border-[var(--border-subtle)] p-2">
        空间候选 · {candidate.modelId} · 源图摘要 {candidate.sourceSha256.slice(0, 12)}
        <button type="button" disabled={disabled || !!running} className={btn} onClick={() => asset.spatialWorld && onGenerated({ ...asset.spatialWorld, worldAssetPath: candidate.mediaPath, backdropMode: candidate.backdropMode })}>载入候选到草稿</button>
      </div>)}
      {!routeLabel ? (
        <p className="text-[10px] text-[var(--text-muted)] leading-relaxed">
          请在「模型中心 → 能力路由 → 3D 空间」绑定 fal.ai / Tripo3D / 腾讯混元 3D 供应商后使用；也可继续手动导入文件。
        </p>
      ) : !routeReady ? (
        <p className="text-[10px] text-[var(--accent-amber-text)]">
          当前绑定的 3D 供应商尚未填写 API Key，请先在「模型中心」补全密钥。
        </p>
      ) : !hasSceneImage ? (
        <p className="text-[10px] text-[var(--accent-amber-text)]">该场景还没有 2D 场景图，请先生成或导入场景图。</p>
      ) : null}
      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          data-testid="scene-world-cloud-depth-btn"
          disabled={disabled || Boolean(running) || !routeReady || !hasSceneImage || !depthSupported}
          title={depthSupported ? "Depth Anything V2 单目深度 → 真深度浮雕" : "真深度浮雕目前仅支持 fal.ai 供应商"}
          onClick={() => void run("depth")}
          className={btn}
        >
          {running === "depth" ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : null}
          <span>真深度浮雕</span>
        </button>
        <button
          type="button"
          data-testid="scene-world-cloud-mesh-btn"
          disabled={disabled || Boolean(running) || !routeReady || !hasSceneImage}
          title="单图转 3D 主体网格 (.glb)，外圈自动补原图天空环幕"
          onClick={() => void run("mesh")}
          className={btn}
        >
          {running === "mesh" ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : null}
          <span>3D 主体 (.glb)</span>
        </button>
        <span className="text-[10px] text-[var(--text-muted)]">
          {running ? "云端生成中，通常 20s–3min，请勿关闭…" : "每次点击只提交一次计费任务"}
        </span>
      </div>
    </div>
  );
}
