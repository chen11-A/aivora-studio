import { useCallback, useEffect, useMemo, useState } from "react";

import type { ProjectWorkspace } from "../../../shared/types/domain";
import type {
  EffectiveVisualSpec,
  TakeVisualSpecProvenance,
  VisualSpecContent,
  VisualSpecImpactReport,
  VisualSpecScope,
  VisualSpecVersion,
} from "../../../shared/types/visual-spec";

import { getDesktopClient } from "../../lib/desktop-client";
import { useStudioStore } from "../../store/useStudioStore";
import { notifyVisualSpecChange } from "./useVisualSpecReviewNotices";

const EMPTY_CONTENT: VisualSpecContent = {
  palette: "",
  materials: "",
  lighting: "",
  composition: "",
  exceptions: "",
  referenceAssetIds: [],
};

export const SCOPE_LABELS: Record<VisualSpecScope, string> = {
  project: "作品级",
  scene: "当前场次",
  shot: "当前镜头",
};

export const SPEC_FIELDS: Array<{ key: keyof Omit<VisualSpecContent, "referenceAssetIds">; label: string; placeholder: string }> = [
  { key: "palette", label: "色彩基调", placeholder: "如：冷青暗调、低饱和雨夜色调" },
  { key: "materials", label: "材质与线条", placeholder: "如：细颗粒胶片质感、水彩湿润边缘" },
  { key: "lighting", label: "光线与色温", placeholder: "如：3200K 室内侧逆暖光配窗外冷蓝补光" },
  { key: "composition", label: "构图与机位", placeholder: "如：低机位对称构图、浅景深突出主体" },
  { key: "exceptions", label: "例外与说明", placeholder: "如：闪回镜可降低饱和度，不影响其余场次" },
];

export function useVisualSpecPanel({
  workspace: propWorkspace,
  activeEpisodeId: propEpisodeId,
  activeShotId: propShotId,
}: {
  workspace?: ProjectWorkspace | null;
  activeEpisodeId?: string | null;
  activeShotId?: string | null;
}) {
  const storeWorkspace = useStudioStore((s) => s.workspace);
  const storeEpisodeId = useStudioStore((s) => s.activeEpisodeId);
  const storeShotId = useStudioStore((s) => s.activeShotId);

  const workspace = propWorkspace !== undefined ? propWorkspace : storeWorkspace;
  const activeEpisodeId = propEpisodeId !== undefined ? propEpisodeId : storeEpisodeId;
  const activeShotId = propShotId !== undefined ? propShotId : storeShotId;

  const activeShot = useMemo(() => {
    if (!workspace) return null;
    return (
      workspace.shots.find((s) => s.id === activeShotId) ??
      workspace.shots.find((s) => s.episodeId === activeEpisodeId) ??
      workspace.shots[0] ??
      null
    );
  }, [workspace, activeEpisodeId, activeShotId]);

  const activeScene = useMemo(() => {
    if (!workspace) return null;
    if (activeShot) {
      return workspace.scenes.find((sc) => sc.id === activeShot.sceneId) ?? null;
    }
    return workspace.scenes.find((sc) => sc.episodeId === activeEpisodeId) ?? workspace.scenes[0] ?? null;
  }, [workspace, activeShot, activeEpisodeId]);

  const [scope, setScope] = useState<VisualSpecScope>("project");
  const [versions, setVersions] = useState<VisualSpecVersion[]>([]);
  const [impact, setImpact] = useState<VisualSpecImpactReport | null>(null);
  const [effectiveSpec, setEffectiveSpec] = useState<EffectiveVisualSpec | null>(null);
  const [provenances, setProvenances] = useState<TakeVisualSpecProvenance[]>([]);
  const [content, setContent] = useState<VisualSpecContent>(EMPTY_CONTENT);
  const [referenceText, setReferenceText] = useState("");
  const [reason, setReason] = useState("");
  const [loading, setLoading] = useState(false);
  const [statusMessage, setStatusMessage] = useState("");
  const [error, setError] = useState("");

  const scopeId = useMemo(() => {
    if (!workspace) return "";
    if (scope === "project") return workspace.project.id;
    if (scope === "scene") return activeScene?.id ?? "";
    return activeShot?.id ?? "";
  }, [workspace, scope, activeScene, activeShot]);

  const latest = versions[0] ?? null;
  const isFrozen = Boolean(latest?.frozen);
  const isReadOnly = Boolean(workspace?.readOnlyReason);

  const loadData = useCallback(async () => {
    if (!workspace || !scopeId) {
      setVersions([]);
      setImpact(null);
      return;
    }
    setLoading(true);
    setError("");
    try {
      const client = getDesktopClient();
      const [vers, imp] = await Promise.all([
        client.listVisualSpecVersions({
          projectId: workspace.project.id,
          scope,
          scopeId,
        }),
        client.previewVisualSpecImpact({
          projectId: workspace.project.id,
          scope,
          scopeId,
        }),
      ]);
      setVersions(vers);
      setImpact(imp);
      const top = vers[0];
      if (top) {
        setContent(top.content);
        setReferenceText(top.content.referenceAssetIds.join(", "));
      } else {
        setContent(EMPTY_CONTENT);
        setReferenceText("");
      }
      if (activeShot) {
        const [eff, provs] = await Promise.all([
          client.resolveEffectiveVisualSpec({
            projectId: workspace.project.id,
            shotId: activeShot.id,
          }),
          client.getTakeVisualSpecProvenance({
            projectId: workspace.project.id,
            shotId: activeShot.id,
          }),
        ]);
        setEffectiveSpec(eff);
        setProvenances(provs);
      } else {
        setEffectiveSpec(null);
        setProvenances([]);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [workspace, scope, scopeId, activeShot]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const handleSave = async (freezeOnSave = false) => {
    if (!workspace || !scopeId) return;
    setLoading(true);
    setError("");
    setStatusMessage("");
    try {
      const refIds = referenceText
        .split(/[,，\s]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const client = getDesktopClient();
      const res = await client.saveVisualSpecVersion({
        projectId: workspace.project.id,
        scope,
        scopeId,
        expectedRevision: latest?.revision ?? 0,
        content: { ...content, referenceAssetIds: refIds },
        reason: reason.trim(),
        frozen: freezeOnSave,
      });
      notifyVisualSpecChange(workspace.project.id);
      setImpact(res.impact);
      setReason("");
      setStatusMessage(
        `已保存${SCOPE_LABELS[scope]}第 ${res.version.revision} 版${res.version.frozen ? "（已冻结）" : ""}；影响 ${res.impact.affectedScenes.length} 场 / ${res.impact.affectedShots.length} 镜，已有素材全部保留。`,
      );
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const handleFreeze = async () => {
    if (!workspace || !scopeId || !latest) return;
    setLoading(true);
    setError("");
    setStatusMessage("");
    try {
      const frozenVersion = await getDesktopClient().freezeVisualSpecVersion({
        projectId: workspace.project.id,
        scope,
        scopeId,
        expectedRevision: latest.revision,
      });
      notifyVisualSpecChange(workspace.project.id);
      setStatusMessage(
        `已冻结${SCOPE_LABELS[scope]}第 ${frozenVersion.revision} 版；冻结后该范围规范将不可修改。`,
      );
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  if (!workspace) {
    return null;
  }

  const shotTakes = activeShot
    ? workspace.takes.filter((t) => t.shotId === activeShot.id && t.kind !== "speech")
    : [];
  return {
    workspace, activeShot, scope, setScope, versions, impact, effectiveSpec, provenances, content,
    setContent, referenceText, setReferenceText, reason, setReason, loading, statusMessage,
    setStatusMessage, error, setError, scopeId, latest, isFrozen, isReadOnly, loadData,
    handleSave, handleFreeze, shotTakes,
  };
}
