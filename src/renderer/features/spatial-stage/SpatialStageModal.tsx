import { SpatialFramingReadout } from "./SpatialFramingReadout";
import { Pause, Play } from "lucide-react";

import { autoInferShotBlocking, inheritPrevShotEndBlocking, mirrorCameraBackToSafeAxis } from "@shared/spatial-auto-blocking";

import { ModalShell } from "../../components/ui/OverlayShell";

import { SpatialStageCanvas } from "./SpatialStageCanvas";
import { SpatialStageFooter } from "./SpatialStageFooter";
import { SpatialStageHeader } from "./SpatialStageHeader";
import { SpatialStageInspector } from "./SpatialStageInspector";
import { TechniqueStageCheck } from "./TechniqueStageCheck";
import { SpatialBakeBindingPanel } from "./SpatialBakeBindingPanel";
import { SpatialSceneBinding } from "./SpatialSceneBinding";
import { SceneSpatialProfilePanel } from "./SceneSpatialProfilePanel";
import SceneSpatialWorldModal from "./SceneSpatialWorldModal";
import { computeOtsReversePair } from "@shared/spatial-camera-axis";
import { SpatialPerspectiveOverlay } from "./SpatialPerspectiveOverlay";
import { SpatialV3ToolbarActions } from "./SpatialV3ToolbarActions";

import { useSpatialStageModal } from "./useSpatialStageModal";

export default function SpatialStageModal(props: Parameters<typeof useSpatialStageModal>[0]) {
  const model = useSpatialStageModal(props);
  const {
    open, onClose, workspace, currentShot, prevShot, onSelectShot, showToast, routeSupport,
    client, epShots, sceneShots, currentShotIdx, prevShotItem, nextShotItem, scene, sceneAsset,
    prevEffectiveBlocking, bindingScene, setBindingScene, sidebarTab, setSidebarTab, viewMode,
    setViewMode, previewRenderPass, setPreviewRenderPass, previewAspect, setPreviewAspect,
    activeEdge, setActiveEdge, history, blocking, setBlocking, handleChangeBlocking,
    projectAspect, displayBlocking, handleCanvasBlockingChange, selectedActorId,
    setSelectedActorId, playProgress, setPlayProgress, playing, setPlaying, baking, calibrating,
    setCalibrating, otsFlip, setOtsFlip, hasRealFirstFrame, bindReferenceVideo,
    setBindReferenceVideo, bindFirstFrameTake, setBindFirstFrameTake, bindEndFrame,
    setBindEndFrame, savingDraft, worldModalOpen, setWorldModalOpen, worldLoadError,
    setWorldLoadError, canvasHandleRef, axisReport, promptPreview, sceneImageUrl, worldAssetUrl,
    actorImageUrls, handleSaveBookmark, handleDeleteBookmark, guideDurationSec, handleSaveDraft,
    handleBakeAndApply,
  } = model;

  return (
    <ModalShell
      open={open}
      onClose={onClose}
      disableClose={baking}
      ariaLabel="3D 空间机位与走位沙盘"
      testId="spatial-stage-modal"
      maxWidthClass="max-w-[1140px]"
      className="bg-[var(--bg-surface)] border border-[var(--border-subtle)] flex flex-col max-h-[90vh]"
    >
      <SpatialStageHeader
        currentShot={currentShot}
        currentShotIdx={currentShotIdx}
        totalShots={epShots.length}
        hasPrevShot={Boolean(prevShotItem)}
        hasNextShot={Boolean(nextShotItem)}
        canInheritPrev={Boolean(prevEffectiveBlocking)}
        hasPrevEffectiveBlocking={Boolean(prevEffectiveBlocking)}
        actorCount={blocking.actors.length}
        viewMode={viewMode}
        activeEdge={activeEdge}
        baking={baking}
        axisReport={axisReport}
        hasSceneAsset={Boolean(sceneAsset)}
        onSelectPrevShot={onSelectShot && prevShotItem ? () => onSelectShot(prevShotItem.id) : onSelectShot ? () => {} : undefined}
        onSelectNextShot={onSelectShot && nextShotItem ? () => onSelectShot(nextShotItem.id) : onSelectShot ? () => {} : undefined}
        onChangeViewMode={setViewMode}
        onChangeActiveEdge={(edge) => {
          setPlaying(false);
          setActiveEdge(edge);
          setPlayProgress(edge === "start" ? 0 : 1);
        }}
        onInheritPrevEnd={() => {
          if (!prevEffectiveBlocking) return;
          setBlocking((curr) =>
            inheritPrevShotEndBlocking(
              curr,
              prevEffectiveBlocking,
              prevShot?.sceneId === currentShot.sceneId,
            ),
          );
          showToast("已承接上一镜收镜终点站位与朝向（当前机位已保留）");
        }}
        onAutoReset={() => {
          const inferred = autoInferShotBlocking({ workspace, shot: currentShot, prevShot });
          setBlocking(inferred);
          setSelectedActorId(inferred.actors[0]?.assetId ?? null);
          showToast("已按当前剧本描述、景别与上一镜站位重新自动排布");
        }}
        onFixAxis={() => {
          setBlocking((curr) => mirrorCameraBackToSafeAxis(curr, prevEffectiveBlocking));
          showToast("已按沙盘双人轴镜像机位，请复核左右顺序与遮挡。");
        }}
        onOpenSceneWorld={() => (sceneAsset ? setWorldModalOpen(true) : setBindingScene(true))}
        v3Actions={
          <SpatialV3ToolbarActions
            canUndo={history.canUndo}
            canRedo={history.canRedo}
            calibrating={calibrating}
            hasTwoActors={blocking.actors.length >= 2}
            onUndo={history.undo}
            onRedo={history.redo}
            onToggleCalibrate={() => {
              if (viewMode !== "camera" || previewAspect !== projectAspect) {
                showToast("请切回作品画幅的导演取景器，再标记透视线。");
                return;
              }
              setPlaying(false);
              setPlayProgress(activeEdge === "start" ? 0 : 1);
              setCalibrating((v) => !v);
            }}
            onReverseOts={() => {
              const pair = computeOtsReversePair(blocking);
              if (!pair) { showToast("两人站位重叠，反打轴线未知。"); return; }
              const pose = otsFlip ? pair.otsAtoB : pair.otsBtoA;
              setOtsFlip((v) => !v);
              setBlocking((c) => ({ ...c, cameraStart: pose, cameraEnd: pose }));
              showToast(
                otsFlip
                  ? "已切换为 A→B 过肩正打（沙盘示意，待核遮挡）"
                  : "已切换为 B→A 过肩反打（沙盘示意，待核遮挡）",
              );
            }}
            onExportOpenPack={() =>
              void client
                .exportSpatialOpenPack({ projectId: workspace.project.id, shotId: currentShot.id })
                .then((r) => showToast(r.message))
            }
          />
        }
        onClose={onClose}
      />

      {/* R48 precision disclaimer + unassociated local scene quick binding */}
      <div
        data-testid="spatial-preview-disclaimer"
        className="px-4 py-1.5 bg-[var(--bg-inset)] border-b border-[var(--border-subtle)] flex flex-wrap items-center justify-between gap-2 text-[11px] text-[var(--text-secondary)] shrink-0"
      >
        <span>
          简化点云/深度预览，不代表生成画面遵循；沙盘用于机位与遮挡预演，最终请对照真实生成画面复核。
        </span>
        {!sceneAsset && (
          <button
            type="button"
            data-testid="spatial-inline-bind-scene-btn"
            onClick={() => setBindingScene(true)}
            className="aivora-pressable px-2 py-0.5 rounded bg-[var(--accent-primary-soft)] border border-[var(--accent-primary-border)] text-[var(--accent-primary-text)] text-[10px] font-medium cursor-pointer"
          >
            未关联场景 · 选择或新建本地场景并关联本镜
          </button>
        )}
      </div>

      {/* Main Stage + Right Sidebar (Stage Inspector / Scene Spatial Profile) */}
      <div className="flex-1 min-h-0 flex overflow-hidden">
        <div className="flex-1 min-w-0 p-3.5 flex flex-col gap-2.5 bg-[var(--bg-canvas)]">
          <div className="relative flex-1 min-h-0 flex flex-col">
            <SpatialStageCanvas
              ref={canvasHandleRef}
              aspectRatio={previewAspect}
              blocking={displayBlocking}
              previewRenderPass={previewRenderPass}
              playProgress={playProgress}
              viewMode={viewMode}
              activeEdge={activeEdge}
              selectedActorId={selectedActorId}
              sceneImageUrl={sceneImageUrl}
              worldAssetUrl={worldAssetUrl}
              actorImageUrls={actorImageUrls}
              spatialWorld={sceneAsset?.spatialWorld}
              onSelectActor={setSelectedActorId}
              onChangeBlocking={handleCanvasBlockingChange}
              onWorldError={setWorldLoadError}
            />
            {calibrating && viewMode === "camera" && previewAspect === projectAspect &&
              !playing && playProgress === (activeEdge === "start" ? 0 : 1) && (
              <SpatialPerspectiveOverlay key={currentShot.id + activeEdge}
                widthPx={previewAspect === "9:16" ? 720 : 1280}
                heightPx={previewAspect === "9:16" ? 1280 : 720}
                onClose={() => setCalibrating(false)}
                onApply={({ vFovDeg }) => {
                  const edge = activeEdge === "start" ? "cameraStart" : "cameraEnd";
                  setBlocking((c) => ({ ...c, [edge]: { ...c[edge], fovDeg: vFovDeg } }));
                  setCalibrating(false);
                  showToast(`已设置${activeEdge === "start" ? "起镜" : "收镜"}估计视角 ${vFovDeg.toFixed(1)}°，俯仰和横滚仅供参考。请保存草稿以复用机位。`);
                }}
              />
            )}
          </div>

          {worldLoadError && (
            <div
              data-testid="spatial-world-load-error"
              className="rounded-lg bg-[var(--accent-amber-soft)] border border-[var(--accent-amber-border)] px-3 py-1.5 text-[11px] text-[var(--accent-amber-ink)]"
            >
              {worldLoadError}
            </div>
          )}

          {/* Playback scrubber, aspect ratio check & compiled spatial prompt preview */}
          <div className="rounded-lg bg-[var(--bg-surface)] border border-[var(--border-subtle)] px-3 py-2 flex flex-col gap-1.5">
            <div className="flex items-center gap-2.5">
              <button
                type="button"
                data-testid="spatial-play-btn"
                onClick={() => setPlaying((p) => !p)}
                className="aivora-pressable h-7 px-2.5 rounded-md bg-[var(--accent-primary)] text-white text-[11px] inline-flex items-center gap-1 cursor-pointer shrink-0"
              >
                {playing ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
                <span>{playing ? "暂停预演" : "播放运镜走位"}</span>
              </button>
              <input
                type="range"
                aria-label="运镜时间轴预演进度"
                min={0}
                max={1}
                step={0.01}
                value={playProgress}
                onChange={(e) => {
                  setPlaying(false);
                  setPlayProgress(Number(e.target.value));
                }}
                className="flex-1 accent-[var(--accent-primary)]"
              />
              <span className="tabular-nums text-[11px] text-[var(--text-secondary)] w-12 text-right">
                {Math.round(playProgress * 100)}%
              </span>
              <div
                className="inline-flex items-center rounded border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-0.5 text-[10px]"
                role="group"
                aria-label="横竖画幅同机位预览"
              >
                {(["16:9", "9:16"] as const).map((ratio) => (
                  <button
                    key={ratio}
                    type="button"
                    data-testid={`spatial-aspect-toggle-${ratio.replace(":", "-")}`}
                    aria-pressed={previewAspect === ratio}
                    onClick={() => setPreviewAspect(ratio)}
                    className={`px-1.5 py-0.5 rounded cursor-pointer ${
                      previewAspect === ratio
                        ? "bg-[var(--accent-primary)] text-white font-medium"
                        : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    {ratio}
                  </button>
                ))}
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2 text-[10px] text-[var(--text-secondary)]">
              {([["起", 0], ["中", 0.5], ["末", 1]] as const).map(([label, progress]) => (
                <button
                  type="button"
                  key={label}
                  aria-label={`查看${label}段构图`}
                  onClick={() => {
                    setPlaying(false);
                    setPlayProgress(progress);
                  }}
                  aria-pressed={playProgress === progress}
                  className="btn-secondary !px-2 !py-0.5"
                >
                  {label}
                </button>
              ))}
              <span>
                检查构图与走位；动作先后和停顿看表演单。镜头 {currentShot.durationSec}s；构图参考烘焙 {guideDurationSec}s。
              </span>
              {previewAspect !== projectAspect && (
                <span data-testid="spatial-aspect-mismatch-note" className="text-[var(--accent-amber-text)]">
                  正在以 {previewAspect} 预览同一机位（等效焦段自动适配；烘焙请切回 {projectAspect}）。
                </span>
              )}
            </div>
            <SpatialFramingReadout stage={displayBlocking} original={blocking} aspect={previewAspect}
              projectAspect={projectAspect} progress={playProgress} topdown={viewMode === "topdown"} />
            {promptPreview && (
              <p
                data-testid="spatial-compiled-prompt-preview"
                className="text-[11px] text-[var(--text-secondary)] max-h-20 overflow-y-auto"
                title={promptPreview}
              >
                机位与走位的文字草稿 · {promptPreview}
              </p>
            )}
          </div>
        </div>

        <div className="w-[310px] shrink-0 border-l border-[var(--border-subtle)] bg-[var(--bg-surface)] flex flex-col min-h-0">
          <div className="p-2 border-b border-[var(--border-subtle)] grid grid-cols-2 gap-1 text-[11px] shrink-0">
            <button
              type="button"
              data-testid="spatial-sidebar-tab-stage"
              onClick={() => setSidebarTab("stage")}
              className={`h-7 rounded-md font-medium cursor-pointer ${
                sidebarTab === "stage"
                  ? "bg-[var(--accent-primary)] text-white"
                  : "bg-[var(--bg-inset)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              机位与排布
            </button>
            <button
              type="button"
              data-testid="spatial-sidebar-tab-profile"
              onClick={() => setSidebarTab("profile")}
              className={`h-7 rounded-md font-medium cursor-pointer ${
                sidebarTab === "profile"
                  ? "bg-[var(--accent-primary)] text-white"
                  : "bg-[var(--bg-inset)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              场景空间档案
            </button>
          </div>

          {sidebarTab === "stage" && <TechniqueStageCheck shot={currentShot} blocking={blocking} />}
          {sidebarTab === "stage" ? (
            <SpatialStageInspector
              previewRenderPass={previewRenderPass}
              onChangePreviewRenderPass={setPreviewRenderPass}
              hasSceneImage={Boolean(sceneImageUrl)}
              blocking={blocking}
              activeEdge={activeEdge}
              selectedActorId={selectedActorId}
              sceneName={sceneAsset?.name ?? scene?.title ?? null}
              spatialWorld={sceneAsset?.spatialWorld}
              aspectRatio={projectAspect}
              bindingPanel={
                <SpatialBakeBindingPanel
                  renderPass={blocking.renderPass}
                  routeSupport={routeSupport}
                  bindReferenceVideo={bindReferenceVideo}
                  bindFirstFrameTake={bindFirstFrameTake}
                  bindEndFrame={bindEndFrame}
                  hasRealFirstFrame={hasRealFirstFrame}
                  onToggleBindRefVideo={setBindReferenceVideo}
                  onToggleBindFirstFrame={setBindFirstFrameTake}
                  onToggleBindEndFrame={setBindEndFrame}
                />
              }
              onSelectActor={setSelectedActorId}
              onChangeBlocking={handleChangeBlocking}
              onSaveCameraBookmark={(label) => void handleSaveBookmark(label)}
              onDeleteCameraBookmark={(id) => void handleDeleteBookmark(id)}
              onApplyCameraBookmark={(bm) => {
                setBlocking((curr) =>
                  activeEdge === "start"
                    ? { ...curr, cameraStart: bm.pose, cameraEnd: bm.pose }
                    : { ...curr, cameraEnd: bm.pose },
                );
                showToast(`已调用固定机位「${bm.label}」`);
              }}
            />
          ) : (
            <SceneSpatialProfilePanel key={workspace.project.id + currentShot.sceneId}
              projectId={workspace.project.id}
              sceneId={currentShot.sceneId}
              sceneTitle={scene?.title ?? sceneAsset?.name ?? currentShot.sceneId}
              sceneShots={sceneShots}
              aspectRatio={projectAspect}
              currentShotId={currentShot.id}
            />
          )}
        </div>
      </div>

      <SpatialStageFooter
        baking={baking}
        savingDraft={savingDraft}
        onCancel={onClose}
        onSaveDraft={() => void handleSaveDraft()}
        onBakeAndGenFirstFrame={() => void handleBakeAndApply({ openFirstFrameGen: true })}
        onBakeAndGenEndFrame={() => void handleBakeAndApply({ openEndFrameGen: true })}
        onBakeAndApply={() => void handleBakeAndApply()}
      />
      <SpatialSceneBinding
        open={bindingScene}
        workspace={workspace}
        shot={currentShot}
        onClose={() => setBindingScene(false)}
        onBound={() => {
          setBindingScene(false);
          setWorldModalOpen(true);
        }}
      />
      {sceneAsset && worldModalOpen && (
        <SceneSpatialWorldModal
          open={worldModalOpen}
          onClose={() => setWorldModalOpen(false)}
          projectId={workspace.project.id}
          asset={sceneAsset}
        />
      )}
    </ModalShell>
  );
}
