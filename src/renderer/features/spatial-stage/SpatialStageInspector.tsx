import { useState, type ReactNode } from "react";
import type { AspectRatio } from "@shared/types/domain";
import { ArrowLeftRight, BookmarkPlus, Camera, Sun, Trash2, User } from "lucide-react";
import {
  applyCameraRigPreset,
  CAMERA_RIG_PRESETS,
  type CameraRigPresetId,
} from "@shared/spatial-auto-blocking";
import {
  SPATIAL_ACTOR_POSE_LABELS,
  SPATIAL_PROP_LABELS,
  SPATIAL_RENDER_PASS_LABELS,
  SPATIAL_TERRAIN_LABELS,
  type SceneSpatialWorld,
  type ShotSpatialBlocking,
  type SpatialActorPose,
  type SpatialActorTrack,
  type SpatialCameraBookmark,
  type SpatialPropKind,
  type SpatialRenderPass,
  type SpatialTerrainPreset,
} from "@shared/types/spatial-stage";
import type { EditableKeyframeEdge } from "./SpatialStageCanvas";
import { SpatialLensControl } from "./SpatialLensControl";

type Props = {
  blocking: ShotSpatialBlocking;
  previewRenderPass: SpatialRenderPass;
  onChangePreviewRenderPass: (next: SpatialRenderPass) => void;
  activeEdge: EditableKeyframeEdge;
  selectedActorId: string | null;
  sceneName: string | null;
  spatialWorld: SceneSpatialWorld | null | undefined;
  hasSceneImage: boolean;
  aspectRatio: AspectRatio;
  /** 烘焙绑定选项面板（由外层按当前视频路由能力渲染） */
  bindingPanel: ReactNode;
  onSelectActor: (assetId: string) => void;
  onChangeBlocking: (next: ShotSpatialBlocking) => void;
  onSaveCameraBookmark: (label: string) => void;
  onDeleteCameraBookmark: (bookmarkId: string) => void;
  onApplyCameraBookmark: (bookmark: SpatialCameraBookmark) => void;
};

export function SpatialStageInspector(props: Props) {
  const {
    blocking,
    previewRenderPass,
    onChangePreviewRenderPass,
    activeEdge,
    selectedActorId,
    sceneName,
    spatialWorld,
    hasSceneImage,
    aspectRatio,
    bindingPanel,
    onSelectActor,
    onChangeBlocking,
    onSaveCameraBookmark,
    onDeleteCameraBookmark,
    onApplyCameraBookmark,
  } = props;

  const [bookmarkName, setBookmarkName] = useState("");
  const activeActor =
    blocking.actors.find((a) => a.assetId === selectedActorId) ?? blocking.actors[0] ?? null;

  function patchActor(assetId: string, patch: Partial<SpatialActorTrack>) {
    onChangeBlocking({
      ...blocking,
      actors: blocking.actors.map((a) => (a.assetId === assetId ? { ...a, ...patch } : a)),
    });
  }

  function handleSwapLeftRightActors() {
    if (blocking.actors.length < 2) return;
    const [first, second, ...rest] = blocking.actors;
    if (!first || !second) return;
    onChangeBlocking({
      ...blocking,
      actors: [
        { ...first, startPos: [...second.startPos], endPos: [...second.endPos], yawDeg: second.yawDeg },
        { ...second, startPos: [...first.startPos], endPos: [...first.endPos], yawDeg: first.yawDeg },
        ...rest,
      ],
    });
  }

  const bookmarks = spatialWorld?.cameraBookmarks ?? [];

  return (
    <aside className="w-[310px] shrink-0 border-l border-[var(--border-subtle)] bg-[var(--bg-surface)] flex flex-col min-h-0">
      <div className="panel-scroll flex-1 p-3 flex flex-col gap-3 text-[11px]">
        {/* Preview selection is local to the window; capture uses the saved export pass. */}
        <div className="flex flex-col gap-1">
          <label htmlFor="spatial-preview-pass" className="font-medium text-[var(--text-secondary)]">当前预览通道</label>
          <select id="spatial-preview-pass" data-testid="spatial-preview-pass-select" value={previewRenderPass} onChange={(e) => onChangePreviewRenderPass(e.target.value as SpatialRenderPass)} className="input-field h-7 px-2 text-[11px]">
            {(Object.keys(SPATIAL_RENDER_PASS_LABELS) as SpatialRenderPass[]).map((key) => <option key={key} value={key}>{SPATIAL_RENDER_PASS_LABELS[key]}</option>)}
          </select>
          <p className="text-[var(--text-muted)]">预览只改变当前窗口；烘焙采用下方的导出通道。灰盒隐藏场景层，角色立绘是面向镜头的平面，不能验证侧背或手指接触。</p>
          <p data-testid="spatial-world-description" className="text-[var(--text-muted)]">{spatialWorld?.backdropMode === "glb_model" && spatialWorld.worldAssetPath ? "当前场景：导入的三维网格；遮挡依赖模型实际几何。" : spatialWorld?.backdropMode === "gaussian_splat" && spatialWorld.worldAssetPath ? "当前场景：简化点云预览，不等同完整高斯渲染。" : spatialWorld?.backdropMode === "depth_mesh" && spatialWorld.worldAssetPath ? "当前场景：基于深度的浮雕，缺少背面和独立前景。" : hasSceneImage ? "当前场景：单图 2.5D 景板，没有真实前后遮挡。" : "尚无场景图或网格；只显示简化场地和角色体块。"}</p>
          {previewRenderPass !== blocking.renderPass && <p role="status" className="text-[var(--accent-amber-text)]">预览与导出通道不同，请在烘焙前核对。</p>}
        </div>
        {/* 1. Render Pass */}
        <div className="flex flex-col gap-1">
          <label className="font-medium text-[var(--text-secondary)]">导出渲染通道</label>
          <select
            data-testid="spatial-render-pass-select"
            value={blocking.renderPass}
            onChange={(e) =>
              onChangeBlocking({ ...blocking, renderPass: e.target.value as SpatialRenderPass })
            }
            className="input-field h-7 px-2 text-[11px]"
          >
            {(Object.keys(SPATIAL_RENDER_PASS_LABELS) as SpatialRenderPass[]).map((key) => (
              <option key={key} value={key}>
                {SPATIAL_RENDER_PASS_LABELS[key]}
              </option>
            ))}
          </select>
        </div>

        {/* 2. Terrain & Key Light */}
        <div className="rounded-lg bg-[var(--bg-inset)] border border-[var(--border-subtle)] p-2.5 flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2">
            <span className="font-medium text-[var(--text-secondary)]">场地结构</span>
            <select
              data-testid="spatial-terrain-select"
              value={blocking.terrainPreset}
              onChange={(e) =>
                onChangeBlocking({
                  ...blocking,
                  terrainPreset: e.target.value as SpatialTerrainPreset,
                })
              }
              className="input-field h-6 px-1.5 text-[11px] w-40"
            >
              {(Object.keys(SPATIAL_TERRAIN_LABELS) as SpatialTerrainPreset[]).map((key) => (
                <option key={key} value={key}>
                  {SPATIAL_TERRAIN_LABELS[key]}
                </option>
              ))}
            </select>
          </div>
          <div className="flex items-center gap-2">
            <Sun className="w-3.5 h-3.5 text-[var(--accent-amber-text)] shrink-0" />
            <span className="text-[var(--text-muted)] shrink-0">主光角度</span>
            <input
              type="range"
              aria-label="三维主光方位角"
              min={-180}
              max={180}
              step={5}
              value={blocking.lightAzimuthDeg}
              onChange={(e) =>
                onChangeBlocking({ ...blocking, lightAzimuthDeg: Number(e.target.value) })
              }
              className="flex-1 accent-[var(--accent-primary)]"
            />
            <span className="tabular-nums text-[10px] w-9 text-right">
              {blocking.lightAzimuthDeg}°
            </span>
          </div>
        </div>

        {/* 3. One-Click Camera Rig Presets & Scene Bookmarks */}
        <div className="flex flex-col gap-1.5">
          <span className="font-medium text-[var(--text-secondary)] inline-flex items-center gap-1">
            <Camera className="w-3.5 h-3.5 text-[var(--accent-primary-text)]" />
            <span>电影机位一键预设（自动守轴）</span>
          </span>
          <div className="grid grid-cols-2 gap-1">
            {CAMERA_RIG_PRESETS.map((preset) => (
              <button
                key={preset.id}
                type="button"
                data-testid={`spatial-cam-preset-${preset.id}`}
                onClick={() =>
                  onChangeBlocking(applyCameraRigPreset(blocking, preset.id as CameraRigPresetId))
                }
                className="aivora-pressable h-6 px-2 rounded bg-[var(--bg-inset)] hover:bg-[var(--bg-hover)] border border-[var(--border-subtle)] text-[10px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] truncate cursor-pointer"
              >
                {preset.label}
              </button>
            ))}
          </div>
          <SpatialLensControl
            blocking={blocking}
            activeEdge={activeEdge}
            aspectRatio={aspectRatio}
            onChangeBlocking={onChangeBlocking}
          />

          {sceneName && (
            <div className="mt-1 rounded-lg bg-[var(--bg-inset)] border border-[var(--border-subtle)] p-2 flex flex-col gap-1.5">
              <span className="text-[10px] text-[var(--text-muted)]">
                「{sceneName}」固定机位书签（跨镜复用防跳场）
              </span>
              <div className="flex items-center gap-1">
                <input
                  type="text"
                  data-testid="spatial-bookmark-input"
                  value={bookmarkName}
                  onChange={(e) => setBookmarkName(e.target.value)}
                  placeholder="如：露天码头岸边机位"
                  className="input-field h-6 px-2 text-[10px] flex-1"
                />
                <button
                  type="button"
                  data-testid="spatial-save-bookmark-btn"
                  onClick={() => {
                    const clean = bookmarkName.trim() || `机位 ${bookmarks.length + 1}`;
                    onSaveCameraBookmark(clean);
                    setBookmarkName("");
                  }}
                  className="aivora-pressable h-6 px-2 rounded bg-[var(--accent-primary)] text-white text-[10px] inline-flex items-center gap-1 shrink-0 cursor-pointer"
                >
                  <BookmarkPlus className="w-3 h-3" />
                  <span>存书签</span>
                </button>
              </div>
              {bookmarks.length > 0 && (
                <div className="flex flex-wrap gap-1">
                  {bookmarks.map((bm) => (
                    <span
                      key={bm.id}
                      className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-[var(--bg-surface)] border border-[var(--border-subtle)] text-[10px]"
                    >
                      <button
                        type="button"
                        onClick={() => onApplyCameraBookmark(bm)}
                        className="text-[var(--accent-primary-text)] hover:underline cursor-pointer"
                      >
                        {bm.label}
                      </button>
                      <button
                        type="button"
                        aria-label={`删除机位书签 ${bm.label}`}
                        onClick={() => onDeleteCameraBookmark(bm.id)}
                        className="text-[var(--text-muted)] hover:text-[var(--accent-danger-text)] cursor-pointer"
                      >
                        <Trash2 className="w-2.5 h-2.5" />
                      </button>
                    </span>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>

        {/* 4. Actor Blocking & Props */}
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between">
            <span className="font-medium text-[var(--text-secondary)] inline-flex items-center gap-1">
              <User className="w-3.5 h-3.5 text-[var(--accent-success-text)]" />
              <span>角色走位与姿态</span>
            </span>
            {blocking.actors.length >= 2 && (
              <button
                type="button"
                data-testid="spatial-swap-actors-btn"
                onClick={handleSwapLeftRightActors}
                className="aivora-pressable px-1.5 py-0.5 rounded bg-[var(--bg-inset)] hover:bg-[var(--bg-hover)] border border-[var(--border-subtle)] text-[10px] text-[var(--text-secondary)] inline-flex items-center gap-1 cursor-pointer"
              >
                <ArrowLeftRight className="w-3 h-3" />
                <span>互换左右</span>
              </button>
            )}
          </div>

          {blocking.actors.length === 0 ? (
            <p className="text-[10px] text-[var(--text-muted)] bg-[var(--bg-inset)] rounded-lg p-2">
              当前镜头未勾选出场角色（纯空镜），仅调度三维场景与摄像机运动。
            </p>
          ) : (
            <>
              <div className="flex flex-wrap gap-1">
                {blocking.actors.map((act) => {
                  const active = act.assetId === activeActor?.assetId;
                  return (
                    <button
                      key={act.assetId}
                      type="button"
                      onClick={() => onSelectActor(act.assetId)}
                      className={`aivora-pressable px-2 py-0.5 rounded-md border text-[11px] inline-flex items-center gap-1 cursor-pointer ${
                        active
                          ? "bg-[var(--accent-primary-soft)] border-[var(--accent-primary)] text-[var(--text-primary)] font-medium"
                          : "bg-[var(--bg-inset)] border-[var(--border-subtle)] text-[var(--text-secondary)]"
                      }`}
                    >
                      <span
                        className="w-2 h-2 rounded-full"
                        style={{ backgroundColor: act.colorHex }}
                      />
                      <span>{act.label}</span>
                    </button>
                  );
                })}
              </div>

              {activeActor && (
                <div className="rounded-lg bg-[var(--bg-inset)] border border-[var(--border-subtle)] p-2.5 flex flex-col gap-2">
                  <div className="grid grid-cols-2 gap-1.5">
                    <div className="flex flex-col gap-0.5">
                      <span className="text-[10px] text-[var(--text-muted)]">动作姿态</span>
                      <select
                        data-testid="spatial-actor-pose-select"
                        value={activeActor.actionPose}
                        onChange={(e) => {
                          const nextPose = e.target.value as SpatialActorPose;
                          const patch: Partial<SpatialActorTrack> = { actionPose: nextPose };
                          if (nextPose === "fly" && activeActor.startPos[1] < 0.2 && activeActor.endPos[1] < 0.2) {
                            patch.startPos = [activeActor.startPos[0], 2.2, activeActor.startPos[2]];
                            patch.endPos = [activeActor.endPos[0], 2.2, activeActor.endPos[2]];
                          } else if ((nextPose === "sit" || nextPose === "prone") && (activeActor.startPos[1] > 0 || activeActor.endPos[1] > 0)) {
                            patch.startPos = [activeActor.startPos[0], 0, activeActor.startPos[2]];
                            patch.endPos = [activeActor.endPos[0], 0, activeActor.endPos[2]];
                          }
                          patchActor(activeActor.assetId, patch);
                        }}
                        className="input-field h-6 px-1.5 text-[10px]"
                      >
                        {(Object.keys(SPATIAL_ACTOR_POSE_LABELS) as SpatialActorPose[]).map((k) => (
                          <option key={k} value={k}>
                            {SPATIAL_ACTOR_POSE_LABELS[k]}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="flex flex-col gap-0.5">
                      <span className="text-[10px] text-[var(--text-muted)]">手持道具</span>
                      <select
                        data-testid="spatial-actor-prop-select"
                        value={activeActor.propKind}
                        onChange={(e) =>
                          patchActor(activeActor.assetId, {
                            propKind: e.target.value as SpatialPropKind,
                          })
                        }
                        className="input-field h-6 px-1.5 text-[10px]"
                      >
                        {(Object.keys(SPATIAL_PROP_LABELS) as SpatialPropKind[]).map((k) => (
                          <option key={k} value={k}>
                            {SPATIAL_PROP_LABELS[k]}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>

                  <div className="flex items-center gap-2">
                    <span className="text-[10px] text-[var(--text-muted)] w-14 shrink-0">
                      {activeEdge === "start" ? "起镜左右X" : "收镜左右X"}
                    </span>
                    <input
                      type="range"
                      min={-6}
                      max={6}
                      step={0.1}
                      value={
                        activeEdge === "start"
                          ? activeActor.startPos[0]
                          : activeActor.endPos[0]
                      }
                      onChange={(e) => {
                        const nextX = Number(e.target.value);
                        patchActor(
                          activeActor.assetId,
                          activeEdge === "start"
                            ? { startPos: [nextX, activeActor.startPos[1], activeActor.startPos[2]] }
                            : { endPos: [nextX, activeActor.endPos[1], activeActor.endPos[2]] },
                        );
                      }}
                      className="flex-1 accent-[var(--accent-primary)]"
                    />
                    <span className="tabular-nums text-[10px] w-9 text-right">
                      {(activeEdge === "start"
                        ? activeActor.startPos[0]
                        : activeActor.endPos[0]
                      ).toFixed(1)}
                    </span>
                  </div>

                  <div className="flex items-center gap-2">
                    <span className="text-[10px] text-[var(--text-muted)] w-14 shrink-0">
                      {activeEdge === "start" ? "起镜高度Y" : "收镜高度Y"}
                    </span>
                    <input
                      type="range"
                      data-testid="spatial-actor-y-slider"
                      aria-label="角色高度Y"
                      min={0}
                      max={6}
                      step={0.2}
                      value={
                        activeEdge === "start"
                          ? activeActor.startPos[1]
                          : activeActor.endPos[1]
                      }
                      onChange={(e) => {
                        const nextY = Number(e.target.value);
                        patchActor(
                          activeActor.assetId,
                          activeEdge === "start"
                            ? { startPos: [activeActor.startPos[0], nextY, activeActor.startPos[2]] }
                            : { endPos: [activeActor.endPos[0], nextY, activeActor.endPos[2]] },
                        );
                      }}
                      className="flex-1 accent-[var(--accent-primary)]"
                    />
                    <span className="tabular-nums text-[10px] w-9 text-right">
                      {(activeEdge === "start"
                        ? activeActor.startPos[1]
                        : activeActor.endPos[1]
                      ).toFixed(1)}m
                    </span>
                  </div>

                  <div className="flex items-center gap-2">
                    <span className="text-[10px] text-[var(--text-muted)] w-14 shrink-0">
                      {activeEdge === "start" ? "起镜纵深Z" : "收镜纵深Z"}
                    </span>
                    <input
                      type="range"
                      data-testid="spatial-actor-z-slider"
                      aria-label="角色纵深Z"
                      min={-5.5}
                      max={5.5}
                      step={0.1}
                      value={
                        activeEdge === "start"
                          ? activeActor.startPos[2]
                          : activeActor.endPos[2]
                      }
                      onChange={(e) => {
                        const nextZ = Number(e.target.value);
                        patchActor(
                          activeActor.assetId,
                          activeEdge === "start"
                            ? { startPos: [activeActor.startPos[0], activeActor.startPos[1], nextZ] }
                            : { endPos: [activeActor.endPos[0], activeActor.endPos[1], nextZ] },
                        );
                      }}
                      className="flex-1 accent-[var(--accent-primary)]"
                    />
                    <span className="tabular-nums text-[10px] w-9 text-right">
                      {(activeEdge === "start"
                        ? activeActor.startPos[2]
                        : activeActor.endPos[2]
                      ).toFixed(1)}
                    </span>
                  </div>

                  <div className="flex items-center gap-2">
                    <span className="text-[10px] text-[var(--text-muted)] w-14 shrink-0">
                      面朝方向
                    </span>
                    <input
                      type="range"
                      min={-180}
                      max={180}
                      step={15}
                      value={activeActor.yawDeg}
                      onChange={(e) =>
                        patchActor(activeActor.assetId, { yawDeg: Number(e.target.value) })
                      }
                      className="flex-1 accent-[var(--accent-primary)]"
                    />
                    <span className="tabular-nums text-[10px] w-9 text-right">
                      {activeActor.yawDeg}°
                    </span>
                  </div>
                </div>
              )}
            </>
          )}
        </div>

        {/* 5. Bake Application Bindings (route-aware) */}
        {bindingPanel}
      </div>
    </aside>
  );
}
