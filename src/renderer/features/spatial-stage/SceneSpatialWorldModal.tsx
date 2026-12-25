import { useState } from "react";
import { Box, FolderUp, Sun, Trash2, X } from "lucide-react";
import { inferLightAnglesFromNotes, inferTerrainPresetFromScene } from "@shared/spatial-auto-blocking";
import type { Asset } from "@shared/types/domain";
import {
  SceneSpatialWorldSchema,
  SPATIAL_BACKDROP_LABELS,
  SPATIAL_TERRAIN_LABELS,
  type SceneSpatialWorld,
  type SpatialBackdropMode,
  type SpatialTerrainPreset,
} from "@shared/types/spatial-stage";
import { ModalShell } from "../../components/ui/OverlayShell";
import { getDesktopClient } from "../../lib/desktop-client";
import { useStudioStore } from "../../store/useStudioStore";
import { SpatialWorldCloudPanel } from "./SpatialWorldCloudPanel";

type Props = {
  open: boolean;
  onClose: () => void;
  projectId: string;
  asset: Asset;
};

export default function SceneSpatialWorldModal(props: Props) {
  const { open, onClose, projectId, asset } = props;
  const showToast = useStudioStore((s) => s.showToast);
  const client = getDesktopClient();

  const initialWorld: SceneSpatialWorld =
    asset.spatialWorld ??
    SceneSpatialWorldSchema.parse({
      terrainPreset: inferTerrainPresetFromScene(null, asset),
      ...inferLightAnglesFromNotes(asset.lightingNotes, null),
    });

  const [draft, setDraft] = useState<SceneSpatialWorld>(initialWorld);
  const [busy, setBusy] = useState(false);

  async function handleImportWorldFile() {
    setBusy(true);
    try {
      const res = await client.importSceneSpatialWorld({
        projectId,
        assetId: asset.id,
      });
      if (res.ok && res.workspace) {
        useStudioStore.setState({ workspace: res.workspace });
        const refreshed = res.workspace.assets.find((a) => a.id === asset.id);
        if (refreshed?.spatialWorld) setDraft(refreshed.spatialWorld);
      }
      showToast(res.message, 3800);
    } finally {
      setBusy(false);
    }
  }

  async function handleSave() {
    setBusy(true);
    try {
      const updated = await client.updateAsset({
        projectId,
        assetId: asset.id,
        spatialWorld: {
          ...draft,
          updatedAt: new Date().toISOString(),
        },
      });
      useStudioStore.setState((state) => ({
        workspace: state.workspace
          ? {
              ...state.workspace,
              assets: state.workspace.assets.map((a) => (a.id === updated.id ? updated : a)),
            }
          : null,
      }));
      showToast(`已保存场景「${asset.name}」的 3D 空间配置`, 3200);
      onClose();
    } finally {
      setBusy(false);
    }
  }

  return (
    <ModalShell
      open={open}
      onClose={onClose}
      disableClose={busy}
      ariaLabel={`配置 ${asset.name} 3D 场景空间`}
      testId="scene-spatial-world-modal"
      maxWidthClass="max-w-[540px]"
      className="bg-[var(--bg-surface)] border border-[var(--border-subtle)] flex flex-col"
    >
      <header className="h-11 px-4 border-b border-[var(--border-subtle)] flex items-center justify-between">
        <span className="text-[13px] font-semibold text-[var(--text-primary)] inline-flex items-center gap-2">
          <Box className="w-4 h-4 text-[var(--accent-primary-text)]" />
          <span>场景 3D 空间与全景世界 · {asset.name}</span>
        </span>
        <button
          type="button"
          onClick={onClose}
          className="p-1 rounded-md hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] cursor-pointer"
        >
          <X className="w-4 h-4" />
        </button>
      </header>

      <div className="p-4 flex flex-col gap-3.5 text-[12px]">
        <p className="text-[11px] text-[var(--text-muted)] leading-relaxed">
          锁定一张 2D 场景图即可直接生成 2.5D 弧形景板或单图深度浮雕立体空间；也支持直接导入单图转 3D 世界生成的{" "}
          <code>.glb / 内嵌 .gltf</code> 网格或 <code>.ply / .splat</code> 点云。点云为简化预览；.splat 最多显示 25 万个位置与颜色，不还原高斯大小、旋转和透明度。沙盘机位用于预演，不保证最终生成画面遵循。
        </p>

        <div className="grid grid-cols-2 gap-2.5">
          <div className="flex flex-col gap-1">
            <label className="text-[11px] text-[var(--text-secondary)]">三维基础地形模板</label>
            <select
              data-testid="scene-world-terrain-select"
              value={draft.terrainPreset}
              onChange={(e) =>
                setDraft({ ...draft, terrainPreset: e.target.value as SpatialTerrainPreset })
              }
              className="input-field h-8 px-2 text-[11px]"
            >
              {(Object.keys(SPATIAL_TERRAIN_LABELS) as SpatialTerrainPreset[]).map((k) => (
                <option key={k} value={k}>
                  {SPATIAL_TERRAIN_LABELS[k]}
                </option>
              ))}
            </select>
          </div>

          <div className="flex flex-col gap-1">
            <label className="text-[11px] text-[var(--text-secondary)]">三维背景空间模式</label>
            <select
              data-testid="scene-world-mode-select"
              value={draft.backdropMode}
              onChange={(e) =>
                setDraft({ ...draft, backdropMode: e.target.value as SpatialBackdropMode })
              }
              className="input-field h-8 px-2 text-[11px]"
            >
              {(Object.keys(SPATIAL_BACKDROP_LABELS) as SpatialBackdropMode[]).map((k) => (
                <option key={k} value={k}>
                  {SPATIAL_BACKDROP_LABELS[k]}
                </option>
              ))}
            </select>
          </div>
        </div>

        {draft.backdropMode === "depth_mesh" && (
          <div className="flex items-center gap-2.5 rounded-lg bg-[var(--bg-inset)] border border-[var(--border-subtle)] px-3 py-2 text-[11px]">
            <span className="text-[var(--text-secondary)] shrink-0">单图立体浮雕纵深</span>
            <input
              type="range"
              min={0.2}
              max={3.5}
              step={0.1}
              value={draft.depthReliefScale}
              onChange={(e) =>
                setDraft({ ...draft, depthReliefScale: Number(e.target.value) })
              }
              className="flex-1 accent-[var(--accent-primary)]"
            />
            <span className="tabular-nums w-8 text-right">{draft.depthReliefScale.toFixed(1)}x</span>
          </div>
        )}

        {draft.backdropMode === "depth_mesh" && !draft.worldAssetPath && (
          <p data-testid="scene-world-flat-hint" className="text-[10px] text-[var(--accent-amber-text)] leading-relaxed">
            尚未绑定真实深度图：沙盘会以平面场景板显示（不再用原图亮度冒充深度）。可用下方「真深度浮雕」一键生成。
          </p>
        )}

        <SpatialWorldCloudPanel
          projectId={projectId}
          asset={asset}
          disabled={busy}
          onBusyChange={setBusy}
          onGenerated={(world) => setDraft(world)}
        />

        <div className="rounded-lg bg-[var(--bg-inset)] border border-[var(--border-subtle)] p-3 flex items-center justify-between gap-3 text-[11px]">
          <div className="min-w-0">
            <div className="font-medium text-[var(--text-primary)]">
              外部 3D 世界 / 深度图资产（可选）
            </div>
            <div className="text-[10px] text-[var(--text-muted)] truncate">
              {draft.worldAssetPath
                ? `✓ 已绑定：${draft.worldAssetPath.split("/").pop()}`
                : "未导入外部 3D 文件（默认自动使用已锁定的 2D 场景参考图构建 2.5D 立体景板）"}
            </div>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              data-testid="scene-import-world-btn"
              disabled={busy}
              onClick={() => void handleImportWorldFile()}
              className="aivora-pressable h-7 px-2.5 rounded-md bg-[var(--bg-surface)] hover:bg-[var(--bg-hover)] border border-[var(--border-subtle)] text-[11px] text-[var(--accent-primary-text)] inline-flex items-center gap-1 cursor-pointer"
            >
              <FolderUp className="w-3.5 h-3.5" />
              <span>导入本地 3D 或深度图</span>
            </button>
            {draft.worldAssetPath && (
              <button
                type="button"
                onClick={() => setDraft({ ...draft, worldAssetPath: null, backdropMode: "card_25d" })}
                className="p-1 rounded hover:bg-[var(--bg-hover)] text-[var(--text-muted)] cursor-pointer"
                title="清除外部 3D 文件"
              >
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>

        <div className="rounded-lg bg-[var(--bg-inset)] border border-[var(--border-subtle)] p-3 flex flex-col gap-2 text-[11px]">
          <span className="font-medium text-[var(--text-secondary)] inline-flex items-center gap-1.5">
            <Sun className="w-3.5 h-3.5 text-[var(--accent-amber-text)]" />
            <span>场景三维主光锚点（正反拍自动保持同一空间光源）</span>
          </span>
          <div className="flex items-center gap-2">
            <span className="text-[var(--text-muted)] w-16">水平方位</span>
            <input
              type="range"
              min={-180}
              max={180}
              step={5}
              value={draft.lightAzimuthDeg}
              onChange={(e) => setDraft({ ...draft, lightAzimuthDeg: Number(e.target.value) })}
              className="flex-1 accent-[var(--accent-primary)]"
            />
            <span className="tabular-nums w-10 text-right">{draft.lightAzimuthDeg}°</span>
          </div>
          <div className="flex items-center gap-2">
            <span className="text-[var(--text-muted)] w-16">俯仰高度</span>
            <input
              type="range"
              min={10}
              max={85}
              step={5}
              value={draft.lightElevationDeg}
              onChange={(e) => setDraft({ ...draft, lightElevationDeg: Number(e.target.value) })}
              className="flex-1 accent-[var(--accent-primary)]"
            />
            <span className="tabular-nums w-10 text-right">{draft.lightElevationDeg}°</span>
          </div>
        </div>
      </div>

      <footer className="h-12 px-4 border-t border-[var(--border-subtle)] flex items-center justify-end gap-2">
        <button
          type="button"
          onClick={onClose}
          className="aivora-pressable h-8 px-3 rounded-lg bg-[var(--bg-inset)] border border-[var(--border-subtle)] text-[12px] text-[var(--text-secondary)] cursor-pointer"
        >
          取消
        </button>
        <button
          type="button"
          data-testid="scene-world-save-btn"
          disabled={busy}
          onClick={() => void handleSave()}
          className="aivora-pressable h-8 px-4 rounded-lg bg-[var(--accent-primary)] text-white text-[12px] font-medium cursor-pointer"
        >
          保存 3D 场景配置
        </button>
      </footer>
    </ModalShell>
  );
}
