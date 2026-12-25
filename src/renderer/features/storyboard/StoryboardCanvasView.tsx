import { useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowRight,
  Film,
  Layers,
  Link2,
  MapPin,
  Maximize2,
  Package,
  RefreshCw,
  Scissors,
  Sparkles,
  User,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import {
  evaluateShotVisualStatus,
  isVideoMediaPath,
  resolvePreviewVisualTake,
  resolveShotTrimWindow,
} from "@shared/media-selection";
import { resolveShotSeamState } from "@shared/shot-seam-helpers";
import { computeVisualReviewInputDigest } from "@shared/visual-review-digest";
import type { Asset, Scene, Shot, Take } from "@shared/types/domain";
import { useAiGenerationStore } from "../../store/useAiGenerationStore";
import { useStudioStore } from "../../store/useStudioStore";

export function StoryboardCanvasView(props: {
  scenes: Scene[];
  shots: Shot[];
  takes: Take[];
  assets: Asset[];
  activeShotId: string | null;
  resolveSrc: (mediaPath: string | null | undefined) => string | null;
  onSelectShot: (shotId: string) => void;
  onOpenDetailShot: (shotId: string) => void;
}) {
  const { scenes, shots, takes, assets, activeShotId, resolveSrc, onSelectShot, onOpenDetailShot } = props;
  const selectTake = useStudioStore((s) => s.selectTake);
  const jumpToShot = useStudioStore((s) => s.jumpToShot);
  const workspace = useStudioStore((s) => s.workspace);
  const modelCenter = useStudioStore((s) => s.modelCenter);
  const openGenerationConfirm = useAiGenerationStore((s) => s.openGenerationConfirm);

  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const panDragRef = useRef<{ startX: number; startY: number; origX: number; origY: number } | null>(null);

  const assetById = useMemo(() => new Map(assets.map((a) => [a.id, a])), [assets]);

  const epOrdinalByShotId = useMemo(() => {
    const map = new Map<string, number>();
    shots.forEach((s, idx) => map.set(s.id, idx));
    return map;
  }, [shots]);

  const swimlanes = useMemo(() => {
    const orderedScenes = [...scenes].sort((a, b) => a.orderIndex - b.orderIndex);
    const groups: Array<{
      sceneId: string;
      sceneTitle: string;
      sceneSummary: string;
      sceneShots: Shot[];
      boundAssets: Array<{
        asset: Asset;
        variantLabel: string | null;
        thumbPath: string | null;
      }>;
    }> = [];

    const bySceneId = new Map<string, Shot[]>();
    for (const s of shots) {
      const list = bySceneId.get(s.sceneId) ?? [];
      list.push(s);
      bySceneId.set(s.sceneId, list);
    }

    const pushGroup = (sceneId: string, sceneTitle: string, sceneSummary: string, sceneShots: Shot[]) => {
      if (sceneShots.length === 0) return;
      const seenKey = new Set<string>();
      const boundAssets: Array<{
        asset: Asset;
        variantLabel: string | null;
        thumbPath: string | null;
      }> = [];

      for (const sh of sceneShots) {
        const allIds = [...sh.characterAssetIds, ...(sh.propAssetIds ?? [])];
        for (const aid of allIds) {
          const asset = assetById.get(aid);
          if (!asset) continue;
          const variantId = sh.assetVariantMap?.[aid] ?? null;
          const variant = variantId ? asset.variants?.find((v) => v.id === variantId) : undefined;
          const dedupeKey = `${aid}|${variant?.id ?? "base"}`;
          if (seenKey.has(dedupeKey)) continue;
          seenKey.add(dedupeKey);
          boundAssets.push({
            asset,
            variantLabel: variant?.label ?? null,
            thumbPath: variant?.mediaPath ?? asset.mediaPath,
          });
        }
      }
      groups.push({ sceneId, sceneTitle, sceneSummary, sceneShots, boundAssets });
    };

    for (const sc of orderedScenes) {
      const list = bySceneId.get(sc.id) ?? [];
      pushGroup(sc.id, sc.title, sc.summary, list);
      bySceneId.delete(sc.id);
    }
    for (const [orphanId, list] of bySceneId.entries()) {
      pushGroup(orphanId, "未分组场次", "", list);
    }
    return groups;
  }, [scenes, shots, assetById]);

  function cycleShotTake(shot: Shot) {
    const candidates = takes
      .filter((t) => t.shotId === shot.id && (t.kind === "video" || t.kind === "image"))
      .sort((a, b) => a.versionNumber - b.versionNumber);
    if (candidates.length < 2) return;
    const active = resolvePreviewVisualTake(shot, takes);
    const curIdx = candidates.findIndex((t) => t.id === active?.id);
    const next = candidates[(curIdx + 1) % candidates.length]!;
    void selectTake(shot.id, next.id, next.kind);
  }

  return (
    <div
      data-testid="storyboard-canvas-view"
      onWheel={(e) => {
        if (e.ctrlKey || e.metaKey) {
          e.preventDefault();
          const delta = e.deltaY < 0 ? 0.1 : -0.1;
          setZoom((z) => Number(Math.max(0.55, Math.min(1.6, z + delta)).toFixed(2)));
        }
      }}
      onPointerDown={(e) => {
        if (e.button === 1 || (e.button === 0 && e.altKey)) {
          e.preventDefault();
          e.currentTarget.setPointerCapture(e.pointerId);
          panDragRef.current = { startX: e.clientX, startY: e.clientY, origX: pan.x, origY: pan.y };
        }
      }}
      onPointerMove={(e) => {
        const st = panDragRef.current;
        if (!st) return;
        setPan({ x: st.origX + (e.clientX - st.startX), y: st.origY + (e.clientY - st.startY) });
      }}
      onPointerUp={(e) => {
        panDragRef.current = null;
        if (e.currentTarget.hasPointerCapture(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId);
        }
      }}
      className="relative flex-1 min-h-0 overflow-auto bg-[var(--bg-canvas)] select-none"
    >
      {/* Floating Canvas Zoom Controls */}
      <div className="sticky top-2.5 left-3 z-20 inline-flex items-center gap-1 px-2 py-1 rounded-xl bg-[var(--bg-surface)]/95 border border-[var(--border-subtle)] shadow-md text-[11px] ml-3 mt-2.5">
        <Layers className="w-3.5 h-3.5 text-[var(--accent-primary-text)] mr-1" />
        <span className="text-[var(--text-secondary)] mr-1 hidden sm:inline">
          场次节点画布（单一数据源 · Alt+拖拽平移 · Ctrl+滚轮缩放）
        </span>
        <button
          type="button"
          data-testid="canvas-zoom-out"
          onClick={() => setZoom((z) => Number(Math.max(0.55, z - 0.15).toFixed(2)))}
          className="h-6 w-6 rounded hover:bg-[var(--bg-hover)] flex items-center justify-center cursor-pointer"
        >
          <ZoomOut className="w-3.5 h-3.5" />
        </button>
        <span data-testid="canvas-zoom-label" className="w-10 text-center tabular-nums text-[var(--text-primary)] font-medium">
          {Math.round(zoom * 100)}%
        </span>
        <button
          type="button"
          data-testid="canvas-zoom-in"
          onClick={() => setZoom((z) => Number(Math.min(1.6, z + 0.15).toFixed(2)))}
          className="h-6 w-6 rounded hover:bg-[var(--bg-hover)] flex items-center justify-center cursor-pointer"
        >
          <ZoomIn className="w-3.5 h-3.5" />
        </button>
        <button
          type="button"
          data-testid="canvas-zoom-reset"
          onClick={() => {
            setZoom(1);
            setPan({ x: 0, y: 0 });
          }}
          title="重置画布缩放与视野"
          className="h-6 px-1.5 rounded hover:bg-[var(--bg-hover)] inline-flex items-center gap-0.5 text-[10px] text-[var(--text-secondary)] cursor-pointer"
        >
          <Maximize2 className="w-3 h-3" />
          <span>复位</span>
        </button>
      </div>

      <div
        style={{
          transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom})`,
          transformOrigin: "top left",
        }}
        className="p-4 flex flex-col gap-5 min-w-max"
      >
        {swimlanes.map((lane, laneIdx) => (
          <section
            key={lane.sceneId}
            data-testid={`canvas-scene-swimlane-${laneIdx}`}
            className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]/75 p-3.5 flex flex-col gap-3 shadow-sm"
          >
            <div className="flex items-center justify-between gap-3 border-b border-[var(--border-subtle)] pb-2">
              <div className="flex items-center gap-2">
                <span className="px-2 py-0.5 rounded-full bg-[var(--accent-primary-soft)] text-[var(--accent-primary-text)] text-[11px] font-semibold">
                  场次 {laneIdx + 1}
                </span>
                <span className="text-[13px] font-semibold text-[var(--text-primary)]">
                  {lane.sceneTitle}
                </span>
                {lane.sceneSummary && (
                  <span className="text-[11px] text-[var(--text-muted)] truncate max-w-md">
                    · {lane.sceneSummary}
                  </span>
                )}
              </div>
              <span className="text-[11px] text-[var(--text-muted)] tabular-nums">
                {lane.sceneShots.length} 个镜头节点 · {lane.boundAssets.length} 个绑定资产
              </span>
            </div>

            <div className="flex items-center gap-4">
              {/* Left Entity Anchor Nodes (Characters + Wardrobe / Scene / Props) */}
              <div
                data-testid={`canvas-entity-column-${laneIdx}`}
                className="w-48 shrink-0 flex flex-col gap-1.5 pr-3 border-r border-dashed border-[var(--border-subtle)]"
              >
                <span className="text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                  本场锚定资产（角色衣橱/场景/道具）
                </span>
                {lane.boundAssets.length === 0 ? (
                  <div className="rounded-lg border border-dashed border-[var(--border-subtle)] p-2 text-[11px] text-[var(--text-muted)]">
                    暂未绑定角色/场景/道具
                  </div>
                ) : (
                  lane.boundAssets.map(({ asset, variantLabel, thumbPath }) => {
                    const thumbUrl = resolveSrc(thumbPath);
                    const Icon =
                      asset.kind === "character" ? User : asset.kind === "scene" ? MapPin : Package;
                    return (
                      <div
                        key={`${asset.id}_${variantLabel ?? "base"}`}
                        data-testid={`canvas-asset-node-${asset.id}`}
                        className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-1.5 flex items-center gap-2 text-[11px]"
                      >
                        <div className="w-8 h-8 rounded bg-black/40 overflow-hidden shrink-0 flex items-center justify-center">
                          {thumbUrl ? (
                            <img src={thumbUrl} alt={asset.name} className="w-full h-full object-cover" />
                          ) : (
                            <Icon className="w-3.5 h-3.5 text-[var(--text-muted)]" />
                          )}
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="font-medium text-[var(--text-primary)] truncate">
                            {asset.name}
                          </div>
                          <div className="text-[10px] text-[var(--text-muted)] truncate">
                            {variantLabel
                              ? `衣橱：${variantLabel}`
                              : asset.kind === "prop"
                                ? "道具锚点"
                                : asset.kind === "scene"
                                  ? "场景锚点"
                                  : "默认造型"}
                          </div>
                        </div>
                      </div>
                    );
                  })
                )}
              </div>

              {/* Horizontal Shot Node Chain with Continuity / Tail-Match Connectors */}
              <div className="flex items-center gap-2">
                {lane.sceneShots.map((shot, sIdx) => {
                  const globalIdx = epOrdinalByShotId.get(shot.id) ?? sIdx;
                  const take = resolvePreviewVisualTake(shot, takes);
                  const thumbSrc = resolveSrc(take?.mediaPath);
                  const isVid = isVideoMediaPath(take?.mediaPath);
                  const win = resolveShotTrimWindow(shot);
                  const freshness = evaluateShotVisualStatus(shot, takes, assets, workspace ? { projectId: workspace.project.id, visualSpecs: workspace.visualSpecs ?? [] } : undefined);
                  const seamState = resolveShotSeamState(shot);
                  const visualReview = seamState?.visualQcReport;
                  const qcStale = Boolean(visualReview && (!workspace || !modelCenter || !visualReview.inputDigest || visualReview.inputDigest !== computeVisualReviewInputDigest(workspace, shot.id, modelCenter)));
                  const qcFlagged = Boolean(!qcStale && visualReview?.flaggedDrift);
                  const active = shot.id === activeShotId;
                  const takeCount = takes.filter(
                    (t) => t.shotId === shot.id && (t.kind === "video" || t.kind === "image"),
                  ).length;

                  const nextInLane = lane.sceneShots[sIdx + 1];
                  const nextSeamState = nextInLane ? resolveShotSeamState(nextInLane) : null;
                  const isTailMatchEdge = Boolean(
                    nextInLane &&
                      (shot.seamTransitionType === "tail_match" ||
                        nextSeamState?.upstreamSeam?.sourceShotId === shot.id),
                  );

                  return (
                    <div key={shot.id} className="flex items-center gap-2">
                      <div
                        data-testid={`canvas-shot-node-${globalIdx}`}
                        onClick={() => onSelectShot(shot.id)}
                        className={`w-[232px] rounded-xl border p-2.5 flex flex-col gap-2 cursor-pointer transition-all ${
                          active
                            ? "bg-[var(--accent-primary-soft)] border-[var(--accent-primary)] ring-2 ring-[var(--ring-focus)] shadow-lg"
                            : "bg-[var(--bg-inset)] border-[var(--border-subtle)] hover:border-[var(--border-strong)]"
                        }`}
                      >
                        <div className="flex items-center justify-between gap-1 text-[11px]">
                          <span className="font-semibold text-[var(--text-primary)] truncate">
                            镜 {String(globalIdx + 1).padStart(2, "0")} · {shot.title}
                          </span>
                          <span className="text-[10px] text-[var(--text-muted)] tabular-nums shrink-0">
                            {win.effectiveDurationSec}s
                          </span>
                        </div>

                        <div className="aspect-video w-full rounded-lg bg-black/70 overflow-hidden relative">
                          {thumbSrc && isVid ? (
                            <video src={thumbSrc} muted preload="metadata" className="w-full h-full object-cover" />
                          ) : thumbSrc ? (
                            <img src={thumbSrc} alt={shot.title} className="w-full h-full object-cover" />
                          ) : (
                            <div className="w-full h-full flex items-center justify-center text-[var(--text-muted)]">
                              <Film className="w-5 h-5" />
                            </div>
                          )}
                          <div className="absolute top-1 left-1 flex items-center gap-1">
                            {take && (
                              <span className="px-1.5 py-0.5 rounded bg-black/75 text-[9px] text-emerald-300 tabular-nums">
                                v{take.versionNumber}/{takeCount}
                              </span>
                            )}
                            {qcFlagged && (
                              <span
                                title={seamState?.visualQcReport?.issues.join("；")}
                                className="px-1 py-0.5 rounded bg-rose-600/90 text-[9px] text-white font-semibold inline-flex items-center gap-0.5"
                              >
                                <AlertTriangle className="w-2.5 h-2.5" />
                                疑似跳帧
                              </span>
                            )}
                            {qcStale && (
                              <span className="px-1 py-0.5 rounded bg-amber-400 text-[9px] text-black font-semibold" title="输入或视觉服务已变化，需要重新审片">审片待复核</span>
                            )}
                            {!qcFlagged && freshness.state === "stale" && (
                              <span className="px-1 py-0.5 rounded bg-amber-400 text-[9px] text-black font-semibold">
                                待更新
                              </span>
                            )}
                          </div>
                        </div>

                        <div className="text-[10px] text-[var(--text-secondary)] line-clamp-2 min-h-[28px]">
                          {shot.dialogue.trim()
                            ? `💬 ${shot.speaker || "对白"}：${shot.dialogue}`
                            : shot.visualPrompt || "暂无画面描述"}
                        </div>

                        <div
                          className="flex items-center justify-between gap-1 pt-1 border-t border-[var(--border-subtle)]"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <button
                            type="button"
                            data-testid={`canvas-btn-gen-${globalIdx}`}
                            onClick={() =>
                              void openGenerationConfirm(
                                shot.id,
                                shot.selectedImageTakeId ? "video" : "image",
                              )
                            }
                            className="h-6 px-1.5 rounded bg-[var(--accent-primary)] text-white text-[10px] font-medium inline-flex items-center gap-0.5 cursor-pointer"
                          >
                            <Sparkles className="w-2.5 h-2.5" />
                            <span>{shot.selectedImageTakeId ? "生视频" : "生首帧"}</span>
                          </button>
                          {takeCount >= 2 && (
                            <button
                              type="button"
                              data-testid={`canvas-btn-cycle-${globalIdx}`}
                              onClick={() => cycleShotTake(shot)}
                              title="快速切换下一候选版本"
                              className="h-6 px-1.5 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[10px] text-[var(--text-secondary)] inline-flex items-center gap-0.5 cursor-pointer"
                            >
                              <RefreshCw className="w-2.5 h-2.5" />
                              <span>切版</span>
                            </button>
                          )}
                          <button
                            type="button"
                            data-testid={`canvas-btn-detail-${globalIdx}`}
                            onClick={() => onOpenDetailShot(shot.id)}
                            className="h-6 px-1.5 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[10px] text-[var(--text-secondary)] cursor-pointer"
                          >
                            精修
                          </button>
                          <button
                            type="button"
                            data-testid={`canvas-btn-editor-${globalIdx}`}
                            onClick={() => void jumpToShot(shot.id).then((ok) => { if (ok) void useStudioStore.getState().setStage("editor"); })}
                            title="跳转到剪辑台对应时间点"
                            className="h-6 px-1.5 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[10px] text-[var(--text-secondary)] inline-flex items-center gap-0.5 cursor-pointer"
                          >
                            <Scissors className="w-2.5 h-2.5" />
                          </button>
                        </div>
                      </div>

                      {/* Seam / Tail-Match Edge Connector */}
                      {nextInLane && (
                        <div
                          data-testid={`canvas-edge-${globalIdx}`}
                          data-tail-match={isTailMatchEdge ? "true" : "false"}
                          className="flex flex-col items-center justify-center w-14 shrink-0"
                        >
                          {isTailMatchEdge ? (
                            <span className="px-1.5 py-0.5 rounded-full bg-emerald-500/20 border border-emerald-400/60 text-emerald-300 text-[9px] font-semibold inline-flex items-center gap-0.5 whitespace-nowrap">
                              <Link2 className="w-2.5 h-2.5" />
                              尾帧接龙
                            </span>
                          ) : (
                            <span className="text-[9px] text-[var(--text-muted)] whitespace-nowrap">
                              {shot.seamTransitionType === "dissolve"
                                ? "叠化"
                                : shot.seamTransitionType === "dip_to_black"
                                  ? "黑场"
                                  : "直切"}
                            </span>
                          )}
                          <svg width="48" height="14" viewBox="0 0 48 14" className="overflow-visible">
                            <line
                              x1="2"
                              y1="7"
                              x2="40"
                              y2="7"
                              stroke={isTailMatchEdge ? "#34d399" : "currentColor"}
                              strokeWidth={isTailMatchEdge ? "2" : "1.25"}
                              strokeDasharray={isTailMatchEdge ? undefined : "3 3"}
                              className="text-[var(--border-strong)]"
                            />
                            <ArrowRight
                              className={`w-3 h-3 ${
                                isTailMatchEdge ? "text-emerald-400" : "text-[var(--text-muted)]"
                              }`}
                              x={36}
                              y={1}
                            />
                          </svg>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          </section>
        ))}
      </div>
    </div>
  );
}
