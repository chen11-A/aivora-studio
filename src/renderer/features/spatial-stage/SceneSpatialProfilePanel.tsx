import { useEffect, useMemo, useState } from "react";
import { AlertTriangle, CheckCircle2, HelpCircle, Plus, Save, ShieldAlert, Trash2 } from "lucide-react";
import type { ShotRelation } from "@shared/shot-relations";
import {
  SPATIAL_CHECK_STATUS_LABELS,
  SPATIAL_EVIDENCE_KINDS,
  SPATIAL_EVIDENCE_LABELS,
  type SpatialCheckStatus,
  type SpatialEvidenceKind,
} from "@shared/spatial-evidence";
import {
  CAMERA_AXIS_SIDE_LABELS,
  CAMERA_AXIS_SIDES,
  createEmptySceneSpatialProfile,
  DOOR_HINGE_LABELS,
  DOOR_HINGE_SIDES,
  DOOR_OPEN_DIRECTIONS,
  DOOR_OPEN_LABELS,
  DOOR_SCREEN_LABELS,
  DOOR_SCREEN_SIDES,
  OCCLUDER_PLACEMENT_LABELS,
  OCCLUDER_PLACEMENTS,
  reviewSceneSpatialContinuity,
  type CameraAxisSide,
  type DoorAxisEntry,
  type DoorHingeSide,
  type DoorOpenDirection,
  type DoorScreenSide,
  type OccluderPlacement,
  type SceneOccluderEntry,
  type SceneSpatialProfile,
} from "@shared/spatial-scene-profile";
import type { Shot } from "@shared/types/domain";
import { getDesktopClient } from "../../lib/desktop-client";
import { useStudioStore } from "../../store/useStudioStore";

type Props = {
  projectId: string;
  sceneId: string;
  sceneTitle: string;
  sceneShots: Shot[];
  currentShotId: string;
};

function statusBadgeClass(status: SpatialCheckStatus): string {
  if (status === "pass") {
    return "bg-[var(--accent-success-soft)] text-[var(--accent-success-text)] border-[var(--accent-success-border)]";
  }
  if (status === "warning") {
    return "bg-[var(--accent-amber-soft)] text-[var(--accent-amber-text)] border-[var(--accent-amber-border)]";
  }
  if (status === "exception") {
    return "bg-[var(--accent-primary-soft)] text-[var(--accent-primary-text)] border-[var(--accent-primary-border)]";
  }
  return "bg-[var(--bg-inset)] text-[var(--text-secondary)] border-[var(--border-subtle)]";
}

export function SceneSpatialProfilePanel(props: Props) {
  const { projectId, sceneId, sceneTitle, sceneShots, currentShotId } = props;
  const showToast = useStudioStore((s) => s.showToast);
  const client = getDesktopClient();

  const [draft, setDraft] = useState<SceneSpatialProfile>(() =>
    createEmptySceneSpatialProfile(projectId, sceneId),
  );
  const [savedExists, setSavedExists] = useState(false);
  const [relations, setRelations] = useState<ShotRelation[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    void Promise.all([
      client.v33SpatialGetSceneProfile({ projectId, sceneId }),
      client.v33SpatialListShotRelations({ projectId }),
    ])
      .then(([profile, rels]) => {
        if (cancelled) return;
        if (profile) {
          setDraft(profile);
          setSavedExists(true);
        } else {
          setDraft(createEmptySceneSpatialProfile(projectId, sceneId));
          setSavedExists(false);
        }
        setRelations(rels);
      })
      .catch(() => {
        if (!cancelled) {
          setDraft(createEmptySceneSpatialProfile(projectId, sceneId));
          setSavedExists(false);
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, sceneId, client]);

  const review = useMemo(
    () =>
      reviewSceneSpatialContinuity({
        profile: savedExists || draft.doors.length > 0 || draft.occluders.length > 0 || draft.evidenceKind !== "unknown" || draft.primaryAxis.label ? draft : null,
        sceneId,
        sceneTitle,
        shots: sceneShots,
        relations,
      }),
    [draft, savedExists, sceneId, sceneTitle, sceneShots, relations],
  );

  function addDoor() {
    const next: DoorAxisEntry = {
      id: `door_${Date.now().toString(36)}`,
      label: `门 ${draft.doors.length + 1}`,
      hingeSide: "left",
      opensDirection: "inward",
      screenSide: "left",
      notes: "",
    };
    setDraft((prev) => ({ ...prev, doors: [...prev.doors, next] }));
  }

  function updateDoor(id: string, patch: Partial<DoorAxisEntry>) {
    setDraft((prev) => ({
      ...prev,
      doors: prev.doors.map((d) => (d.id === id ? { ...d, ...patch } : d)),
    }));
  }

  function removeDoor(id: string) {
    setDraft((prev) => ({ ...prev, doors: prev.doors.filter((d) => d.id !== id) }));
  }

  function addOccluder() {
    const next: SceneOccluderEntry = {
      id: `occ_${Date.now().toString(36)}`,
      label: `遮挡物 ${draft.occluders.length + 1}`,
      placement: "foreground",
      blocksSightline: false,
      notes: "",
    };
    setDraft((prev) => ({ ...prev, occluders: [...prev.occluders, next] }));
  }

  function updateOccluder(id: string, patch: Partial<SceneOccluderEntry>) {
    setDraft((prev) => ({
      ...prev,
      occluders: prev.occluders.map((o) => (o.id === id ? { ...o, ...patch } : o)),
    }));
  }

  function removeOccluder(id: string) {
    setDraft((prev) => ({ ...prev, occluders: prev.occluders.filter((o) => o.id !== id) }));
  }

  function toggleIntentionalCrossing(shotId: string, enabled: boolean) {
    setDraft((prev) => {
      const rest = prev.intentionalAxisCrossings.filter((c) => c.shotId !== shotId);
      return {
        ...prev,
        intentionalAxisCrossings: enabled ? [...rest, { shotId, reason: "" }] : rest,
      };
    });
  }

  function updateCrossingReason(shotId: string, reason: string) {
    setDraft((prev) => ({
      ...prev,
      intentionalAxisCrossings: prev.intentionalAxisCrossings.map((c) =>
        c.shotId === shotId ? { ...c, reason } : c,
      ),
    }));
  }

  async function handleSave() {
    if (saving) return;
    setSaving(true);
    try {
      const saved = await client.v33SpatialSaveSceneProfile({
        projectId,
        sceneId,
        doors: draft.doors,
        occluders: draft.occluders,
        primaryAxis: draft.primaryAxis,
        intentionalAxisCrossings: draft.intentionalAxisCrossings,
        evidenceKind: draft.evidenceKind,
        evidenceNote: draft.evidenceNote,
      });
      setDraft(saved);
      setSavedExists(true);
      showToast(`已保存「${sceneTitle}」空间档案（v${saved.version}）`);
    } catch (err) {
      showToast(`保存空间档案失败：${err instanceof Error ? err.message : String(err)}`, 4000);
    } finally {
      setSaving(false);
    }
  }

  const currentCrossing = draft.intentionalAxisCrossings.find((c) => c.shotId === currentShotId);

  return (
    <div
      data-testid="scene-spatial-profile-panel"
      className="panel-scroll flex-1 p-3 flex flex-col gap-3 text-[11px]"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="font-semibold text-[var(--text-primary)] truncate">
            场景空间档案 · {sceneTitle}
          </div>
          <div className="text-[10px] text-[var(--text-muted)]">
            {savedExists ? `版本 v${draft.version} · 同场 ${sceneShots.length} 镜` : `尚未保存 · 同场 ${sceneShots.length} 镜`}
          </div>
        </div>
        <button
          type="button"
          data-testid="scene-spatial-profile-save-btn"
          disabled={saving || loading}
          onClick={() => void handleSave()}
          className="aivora-pressable h-7 px-2.5 rounded-md bg-[var(--accent-primary)] text-white text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer shrink-0 disabled:opacity-50"
        >
          <Save className="w-3 h-3" />
          <span>{saving ? "保存中…" : "保存档案"}</span>
        </button>
      </div>

      {/* Evidence type */}
      <div className="rounded-lg bg-[var(--bg-inset)] border border-[var(--border-subtle)] p-2.5 flex flex-col gap-1.5">
        <label className="font-medium text-[var(--text-secondary)]">
          空间证据类型
          <select
            aria-label="空间证据类型"
            data-testid="scene-profile-evidence-select"
            value={draft.evidenceKind}
            onChange={(e) =>
              setDraft((prev) => ({ ...prev, evidenceKind: e.target.value as SpatialEvidenceKind }))
            }
            className="input-field w-full h-7 px-2 mt-1 text-[11px]"
          >
            {SPATIAL_EVIDENCE_KINDS.map((kind) => (
              <option key={kind} value={kind}>
                {SPATIAL_EVIDENCE_LABELS[kind]}
              </option>
            ))}
          </select>
        </label>
        <input
          type="text"
          aria-label="空间证据说明"
          placeholder="证据说明（例如：已对照第 1-4 镜实拍/生成图确认门轴）"
          value={draft.evidenceNote}
          onChange={(e) => setDraft((prev) => ({ ...prev, evidenceNote: e.target.value }))}
          className="input-field h-7 px-2 text-[11px]"
        />
        <p className="text-[10px] text-[var(--text-muted)] leading-relaxed">
          仅「实拍照片 / 三维网格 / 实际生成画面」可支持判定通过；深度预览或未知证据一律提示「需人工复核」。
        </p>
      </div>

      {/* Primary axis */}
      <div className="rounded-lg bg-[var(--bg-inset)] border border-[var(--border-subtle)] p-2.5 flex flex-col gap-1.5">
        <div className="font-medium text-[var(--text-secondary)]">本场 180° 主轴线</div>
        <input
          type="text"
          aria-label="主轴线名称"
          placeholder="轴线说明（如：顾玄与沈清对峙轴线）"
          value={draft.primaryAxis.label}
          onChange={(e) =>
            setDraft((prev) => ({
              ...prev,
              primaryAxis: { ...prev.primaryAxis, label: e.target.value },
            }))
          }
          className="input-field h-7 px-2 text-[11px]"
        />
        <div className="grid grid-cols-2 gap-1.5">
          <input
            type="text"
            aria-label="画面左侧锚点"
            placeholder="左侧锚点（如：顾玄）"
            value={draft.primaryAxis.leftAnchor}
            onChange={(e) =>
              setDraft((prev) => ({
                ...prev,
                primaryAxis: { ...prev.primaryAxis, leftAnchor: e.target.value },
              }))
            }
            className="input-field h-7 px-2 text-[11px]"
          />
          <input
            type="text"
            aria-label="画面右侧锚点"
            placeholder="右侧锚点（如：沈清）"
            value={draft.primaryAxis.rightAnchor}
            onChange={(e) =>
              setDraft((prev) => ({
                ...prev,
                primaryAxis: { ...prev.primaryAxis, rightAnchor: e.target.value },
              }))
            }
            className="input-field h-7 px-2 text-[11px]"
          />
        </div>
        <select
          aria-label="主轴线机位侧"
          value={draft.primaryAxis.cameraSide}
          onChange={(e) =>
            setDraft((prev) => ({
              ...prev,
              primaryAxis: { ...prev.primaryAxis, cameraSide: e.target.value as CameraAxisSide },
            }))
          }
          className="input-field h-7 px-2 text-[11px]"
        >
          {CAMERA_AXIS_SIDES.map((side) => (
            <option key={side} value={side}>
              {CAMERA_AXIS_SIDE_LABELS[side]}
            </option>
          ))}
        </select>
      </div>

      {/* Doors / Doorways */}
      <div className="rounded-lg bg-[var(--bg-inset)] border border-[var(--border-subtle)] p-2.5 flex flex-col gap-2">
        <div className="flex items-center justify-between">
          <span className="font-medium text-[var(--text-secondary)]">门轴 / 出入口 ({draft.doors.length})</span>
          <button
            type="button"
            data-testid="scene-profile-add-door-btn"
            onClick={addDoor}
            className="aivora-pressable text-[10px] text-[var(--accent-primary-text)] inline-flex items-center gap-0.5 cursor-pointer"
          >
            <Plus className="w-3 h-3" />
            <span>新增门轴</span>
          </button>
        </div>
        {draft.doors.length === 0 ? (
          <p className="text-[10px] text-[var(--text-muted)]">未登记门轴（缺门轴记录将提示需人工复核）</p>
        ) : (
          draft.doors.map((door) => (
            <div
              key={door.id}
              className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2 flex flex-col gap-1.5"
            >
              <div className="flex items-center gap-1.5">
                <input
                  type="text"
                  aria-label="门名称"
                  value={door.label}
                  onChange={(e) => updateDoor(door.id, { label: e.target.value })}
                  className="input-field h-6 px-1.5 text-[11px] flex-1"
                />
                <button
                  type="button"
                  aria-label={`删除门 ${door.label}`}
                  onClick={() => removeDoor(door.id)}
                  className="p-1 rounded hover:bg-[var(--bg-hover)] text-[var(--text-muted)] cursor-pointer"
                >
                  <Trash2 className="w-3 h-3" />
                </button>
              </div>
              <div className="grid grid-cols-3 gap-1">
                <select
                  aria-label="合页位置"
                  value={door.hingeSide}
                  onChange={(e) => updateDoor(door.id, { hingeSide: e.target.value as DoorHingeSide })}
                  className="input-field h-6 px-1 text-[10px]"
                >
                  {DOOR_HINGE_SIDES.map((s) => (
                    <option key={s} value={s}>{DOOR_HINGE_LABELS[s]}</option>
                  ))}
                </select>
                <select
                  aria-label="开关方向"
                  value={door.opensDirection}
                  onChange={(e) => updateDoor(door.id, { opensDirection: e.target.value as DoorOpenDirection })}
                  className="input-field h-6 px-1 text-[10px]"
                >
                  {DOOR_OPEN_DIRECTIONS.map((s) => (
                    <option key={s} value={s}>{DOOR_OPEN_LABELS[s]}</option>
                  ))}
                </select>
                <select
                  aria-label="画面方位"
                  value={door.screenSide}
                  onChange={(e) => updateDoor(door.id, { screenSide: e.target.value as DoorScreenSide })}
                  className="input-field h-6 px-1 text-[10px]"
                >
                  {DOOR_SCREEN_SIDES.map((s) => (
                    <option key={s} value={s}>{DOOR_SCREEN_LABELS[s]}</option>
                  ))}
                </select>
              </div>
            </div>
          ))
        )}
      </div>

      {/* Occluders */}
      <div className="rounded-lg bg-[var(--bg-inset)] border border-[var(--border-subtle)] p-2.5 flex flex-col gap-2">
        <div className="flex items-center justify-between">
          <span className="font-medium text-[var(--text-secondary)]">主要遮挡物 ({draft.occluders.length})</span>
          <button
            type="button"
            data-testid="scene-profile-add-occluder-btn"
            onClick={addOccluder}
            className="aivora-pressable text-[10px] text-[var(--accent-primary-text)] inline-flex items-center gap-0.5 cursor-pointer"
          >
            <Plus className="w-3 h-3" />
            <span>新增遮挡物</span>
          </button>
        </div>
        {draft.occluders.length === 0 ? (
          <p className="text-[10px] text-[var(--text-muted)]">未登记主要遮挡物（书架、立柱、餐桌等）</p>
        ) : (
          draft.occluders.map((occ) => (
            <div
              key={occ.id}
              className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2 flex flex-col gap-1.5"
            >
              <div className="flex items-center gap-1.5">
                <input
                  type="text"
                  aria-label="遮挡物名称"
                  value={occ.label}
                  onChange={(e) => updateOccluder(occ.id, { label: e.target.value })}
                  className="input-field h-6 px-1.5 text-[11px] flex-1"
                />
                <button
                  type="button"
                  aria-label={`删除遮挡物 ${occ.label}`}
                  onClick={() => removeOccluder(occ.id)}
                  className="p-1 rounded hover:bg-[var(--bg-hover)] text-[var(--text-muted)] cursor-pointer"
                >
                  <Trash2 className="w-3 h-3" />
                </button>
              </div>
              <div className="flex items-center gap-2">
                <select
                  aria-label="遮挡物层次"
                  value={occ.placement}
                  onChange={(e) =>
                    updateOccluder(occ.id, { placement: e.target.value as OccluderPlacement })
                  }
                  className="input-field h-6 px-1.5 text-[10px] flex-1"
                >
                  {OCCLUDER_PLACEMENTS.map((p) => (
                    <option key={p} value={p}>{OCCLUDER_PLACEMENT_LABELS[p]}</option>
                  ))}
                </select>
                <label className="inline-flex items-center gap-1 text-[10px] text-[var(--text-secondary)] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={Boolean(occ.blocksSightline)}
                    onChange={(e) => updateOccluder(occ.id, { blocksSightline: e.target.checked })}
                  />
                  <span>阻挡视线</span>
                </label>
              </div>
            </div>
          ))
        )}
      </div>

      {/* Intentional axis crossing for current shot */}
      <div className="rounded-lg bg-[var(--bg-inset)] border border-[var(--border-subtle)] p-2.5 flex flex-col gap-1.5">
        <label className="inline-flex items-center gap-1.5 font-medium text-[var(--text-secondary)] cursor-pointer">
          <input
            type="checkbox"
            data-testid="scene-profile-intentional-crossing-checkbox"
            checked={Boolean(currentCrossing)}
            onChange={(e) => toggleIntentionalCrossing(currentShotId, e.target.checked)}
          />
          <span>本镜登记为有意越轴（必须说明理由）</span>
        </label>
        {currentCrossing && (
          <input
            type="text"
            aria-label="本镜有意越轴理由"
            data-testid="scene-profile-crossing-reason-input"
            placeholder="填写导演调度理由（例如：角色转身冲向门外，借动作轴线自然切换）"
            value={currentCrossing.reason}
            onChange={(e) => updateCrossingReason(currentShotId, e.target.value)}
            className="input-field h-7 px-2 text-[11px]"
          />
        )}
      </div>

      {/* Live multi-shot continuity review */}
      <div
        data-testid="scene-spatial-review-report"
        className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-2.5 flex flex-col gap-2"
      >
        <div className="flex items-center justify-between gap-2">
          <span className="font-semibold text-[var(--text-primary)]">同场多镜空间复核</span>
          <span
            data-testid="scene-spatial-review-status"
            className={`px-2 py-0.5 rounded-full border text-[10px] font-medium ${statusBadgeClass(review.status)}`}
          >
            {SPATIAL_CHECK_STATUS_LABELS[review.status]}
          </span>
        </div>
        <p className="text-[10px] text-[var(--text-secondary)] leading-relaxed">{review.summary}</p>
        <div className="flex flex-col gap-1.5">
          {review.items.map((item, idx) => (
            <div
              key={`${item.code}-${item.shotId ?? idx}`}
              className={`rounded border px-2 py-1.5 text-[10px] leading-relaxed flex items-start gap-1.5 ${statusBadgeClass(item.status)}`}
            >
              {item.status === "pass" ? (
                <CheckCircle2 className="w-3.5 h-3.5 shrink-0 mt-0.5" />
              ) : item.status === "warning" ? (
                <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
              ) : item.status === "exception" ? (
                <ShieldAlert className="w-3.5 h-3.5 shrink-0 mt-0.5" />
              ) : (
                <HelpCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
              )}
              <span>{item.reason}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
