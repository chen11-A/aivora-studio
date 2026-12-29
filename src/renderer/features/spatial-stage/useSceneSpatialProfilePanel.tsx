import { useEffect, useMemo, useState } from "react";

import type { ShotRelation } from "@shared/shot-relations";
import { type SpatialCheckStatus } from "@shared/spatial-evidence";
import {
  createEmptySceneSpatialProfile,
  reviewSceneSpatialContinuity,
  type DoorAxisEntry,
  type SceneOccluderEntry,
  type SceneSpatialProfile,
} from "@shared/spatial-scene-profile";
import type { AspectRatio, Shot } from "@shared/types/domain";
import { getDesktopClient } from "../../lib/desktop-client";
import { useStudioStore } from "../../store/useStudioStore";

type Props = {
  projectId: string;
  sceneId: string;
  sceneTitle: string;
  sceneShots: Shot[];
  aspectRatio?: AspectRatio;
  currentShotId: string;
};

export function statusBadgeClass(status: SpatialCheckStatus): string {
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

export function useSceneSpatialProfilePanel(props: Props) {
  const { projectId, sceneId, sceneTitle, sceneShots, currentShotId } = props;
  const showToast = useStudioStore((s) => s.showToast);
  const client = useMemo(() => getDesktopClient(), [projectId, sceneId]);

  const [draft, setDraft] = useState<SceneSpatialProfile>(() =>
    createEmptySceneSpatialProfile(projectId, sceneId),
  );
  const [savedExists, setSavedExists] = useState(false);
  const [relations, setRelations] = useState<ShotRelation[]>([]);
  const [loadFailed, setLoadFailed] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setLoadFailed(false);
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
          setLoadFailed(true);
          setRelations([]);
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
      hingeSide: "unknown",
      opensDirection: "unknown",
      screenSide: "unknown",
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
      placement: "unknown",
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
    if (saving || loading || loadFailed) return;
    setSaving(true);
    try {
      const saved = await client.v33SpatialSaveSceneProfile({
        projectId,
        sceneId,
        expectedVersion: draft.version,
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
  return {
    sceneTitle, sceneShots, currentShotId, draft, setDraft, savedExists, loading, saving, review, loadFailed,
    addDoor, updateDoor, removeDoor, addOccluder, updateOccluder, removeOccluder,
    toggleIntentionalCrossing, updateCrossingReason, handleSave, currentCrossing,
  };
}
