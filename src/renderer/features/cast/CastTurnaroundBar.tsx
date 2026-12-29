import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { Box, Check, Copy, FolderHeart, ImageUp, Layers } from "lucide-react";
import type { Asset } from "@shared/types/domain";
import { SPATIAL_BACKDROP_LABELS, SPATIAL_TERRAIN_LABELS } from "@shared/types/spatial-stage";
import { getDesktopClient } from "../../lib/desktop-client";
import { useStudioStore } from "../../store/useStudioStore";

const LazySceneSpatialWorldModal = lazy(() => import("../spatial-stage/SceneSpatialWorldModal"));

export function CastTurnaroundBar(props: {
  projectId: string;
  asset: Asset;
  onImportImage: (assetId: string) => void;
}) {
  const { projectId, asset, onImportImage } = props;
  const showToast = useStudioStore((s) => s.showToast);
  const [prompt, setPrompt] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [savingShared, setSavingShared] = useState(false);
  const [copied, setCopied] = useState(false);
  const [worldModalOpen, setWorldModalOpen] = useState(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1800);
    return () => clearTimeout(timer);
  }, [copied]);

  if (asset.kind !== "character" && asset.kind !== "scene" && asset.kind !== "prop") return null;

  async function handleBuildPrompt() {
    setBusy(true);
    try {
      const res = await getDesktopClient().buildTurnaroundPrompt({ projectId, assetId: asset.id });
      if (res.ok && res.prompt) {
        setPrompt(res.prompt);
        showToast(res.message, 3200);
      } else {
        showToast(res.message || "生成三视图提示词失败", 3500);
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleCopy() {
    if (!prompt) return;
    try {
      await navigator.clipboard.writeText(prompt);
      if (mountedRef.current) setCopied(true);
      showToast("已复制角色三视图提示词，可直接粘贴到生图工具或 Flow", 3200);
    } catch {
      showToast("复制失败，请手动选中复制", 3000);
    }
  }

  async function handleSaveToSharedLibrary() {
    setSavingShared(true);
    try {
      const res = await getDesktopClient().saveAssetToSharedLibrary({ projectId, assetId: asset.id });
      showToast(res.message, 3200);
    } finally {
      setSavingShared(false);
    }
  }

  return (
    <div className="flex flex-col gap-2">
      {asset.kind === "scene" && (
        <div className="rounded-lg bg-[var(--bg-inset)] border border-[var(--border-subtle)] p-2.5 flex items-center justify-between gap-2">
          <div className="min-w-0">
            <span className="text-[11px] font-medium text-[var(--text-secondary)] flex items-center gap-1.5">
              <Box className="w-3.5 h-3.5 text-[var(--accent-primary-text)] shrink-0" />
              <span>场景 3D 空间与固定机位</span>
            </span>
            <span className="text-[10px] text-[var(--text-muted)] truncate block">
              {asset.spatialWorld
                ? `${SPATIAL_TERRAIN_LABELS[asset.spatialWorld.terrainPreset]} · ${SPATIAL_BACKDROP_LABELS[asset.spatialWorld.backdropMode]}（${asset.spatialWorld.cameraBookmarks.length} 个机位书签）`
                : "默认按名称自动匹配 3D 地形 + 2.5D 立体景板"}
            </span>
          </div>
          <button
            type="button"
            data-testid="btn-open-scene-spatial-world"
            onClick={() => setWorldModalOpen(true)}
            className="aivora-pressable h-6 px-2.5 rounded-md bg-[var(--accent-primary-soft)] hover:brightness-110 border border-[var(--accent-primary-border)] text-[10px] text-[var(--accent-primary-text)] font-medium cursor-pointer shrink-0"
          >
            配置 3D 空间
          </button>
          {worldModalOpen && (
            <Suspense fallback={null}>
              <LazySceneSpatialWorldModal
                open={worldModalOpen}
                onClose={() => setWorldModalOpen(false)}
                projectId={projectId}
                asset={asset}
              />
            </Suspense>
          )}
        </div>
      )}

      {asset.kind === "character" && (
        <div className="rounded-lg bg-[var(--bg-inset)] border border-[var(--border-subtle)] p-2.5 flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-medium text-[var(--text-secondary)] flex items-center gap-1.5">
              <Layers className="w-3.5 h-3.5 text-[var(--accent-primary-text)] shrink-0" />
              <span>角色三视图防脸飘（正/侧/背）</span>
            </span>
            <button
              type="button"
              data-testid="btn-cast-turnaround"
              disabled={busy}
              onClick={() => void handleBuildPrompt()}
              className="aivora-pressable h-6 px-2 rounded-md bg-[var(--accent-primary-soft)] hover:brightness-110 border border-[var(--accent-primary-border)] text-[10px] text-[var(--accent-primary-text)] font-medium cursor-pointer disabled:opacity-50 shrink-0"
            >
              {prompt ? "刷新提示词" : "生成三视图提示词"}
            </button>
          </div>
          {prompt && (
            <div className="flex flex-col gap-1.5">
              <textarea
                readOnly
                rows={3}
                data-testid="cast-turnaround-prompt-box"
                value={prompt}
                className="input-field text-[11px] leading-relaxed resize-none select-all"
              />
              <div className="grid grid-cols-2 gap-1.5">
                <button
                  type="button"
                  data-testid="btn-copy-turnaround-prompt"
                  onClick={() => void handleCopy()}
                  className="btn-secondary h-7 text-[11px] justify-center"
                >
                  {copied ? <Check className="w-3 h-3 text-[var(--accent-success-text)]" /> : <Copy className="w-3 h-3" />}
                  <span>{copied ? "已复制" : "复制提示词"}</span>
                </button>
                <button
                  type="button"
                  data-testid="btn-import-turnaround"
                  onClick={() => onImportImage(asset.id)}
                  className="btn-secondary h-7 text-[11px] justify-center"
                >
                  <ImageUp className="w-3 h-3" />
                  <span>导入三视图</span>
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      <button
        type="button"
        data-testid="btn-save-to-shared-library"
        disabled={savingShared}
        onClick={() => void handleSaveToSharedLibrary()}
        className="btn-secondary h-8 w-full justify-center text-[11px]"
        title="将当前角色/场景/道具安全保存到跨作品共享素材库（含目录与同名哈希保护）"
      >
        <FolderHeart className="w-3.5 h-3.5 text-[var(--accent-primary-text)]" />
        <span>{savingShared ? "保存中…" : "保存到共享素材库"}</span>
      </button>
    </div>
  );
}
