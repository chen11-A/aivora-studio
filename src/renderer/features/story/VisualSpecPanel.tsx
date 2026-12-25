import { useCallback, useEffect, useMemo, useState } from "react";
import { CheckCircle2, Eye, Layers, Lock, RefreshCw, Save, ShieldAlert } from "lucide-react";
import type { ProjectWorkspace } from "../../../shared/types/domain";
import type {
  EffectiveVisualSpec,
  TakeVisualSpecProvenance,
  VisualSpecContent,
  VisualSpecImpactReport,
  VisualSpecScope,
  VisualSpecVersion,
} from "../../../shared/types/visual-spec";
import { evaluateTakeVisualSpecNotice } from "../../../shared/visual-spec-freshness";
import { getDesktopClient } from "../../lib/desktop-client";
import { useStudioStore } from "../../store/useStudioStore";

const EMPTY_CONTENT: VisualSpecContent = {
  palette: "",
  materials: "",
  lighting: "",
  composition: "",
  exceptions: "",
  referenceAssetIds: [],
};

const SCOPE_LABELS: Record<VisualSpecScope, string> = {
  project: "作品级",
  scene: "当前场次",
  shot: "当前镜头",
};

const SPEC_FIELDS: Array<{ key: keyof Omit<VisualSpecContent, "referenceAssetIds">; label: string; placeholder: string }> = [
  { key: "palette", label: "色彩基调", placeholder: "如：冷青暗调、低饱和雨夜色调" },
  { key: "materials", label: "材质与线条", placeholder: "如：细颗粒胶片质感、水彩湿润边缘" },
  { key: "lighting", label: "光线与色温", placeholder: "如：3200K 室内侧逆暖光配窗外冷蓝补光" },
  { key: "composition", label: "构图与机位", placeholder: "如：低机位对称构图、浅景深突出主体" },
  { key: "exceptions", label: "例外与说明", placeholder: "如：闪回镜可降低饱和度，不影响其余场次" },
];

export function VisualSpecPanel({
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
    return <p className="text-[12px] text-[var(--text-muted)]">请先打开作品以管理三级视觉规范。</p>;
  }

  const shotTakes = activeShot
    ? workspace.takes.filter((t) => t.shotId === activeShot.id && t.kind !== "speech")
    : [];

  return (
    <div className="space-y-4 text-[12px]" data-testid="visual-spec-panel">
      <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3 space-y-1">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 font-semibold text-[var(--text-primary)]">
            <Layers className="w-3.5 h-3.5 text-[var(--accent-primary-text)]" />
            <span>三级视觉规范继承（镜头 &gt; 场次 &gt; 作品）</span>
          </div>
          <button
            type="button"
            className="btn-secondary text-[11px]"
            disabled={loading}
            onClick={() => void loadData()}
          >
            <RefreshCw className={`w-3 h-3 ${loading ? "animate-spin" : ""}`} />
            <span>刷新</span>
          </button>
        </div>
        <p className="text-[11px] text-[var(--text-muted)] leading-relaxed">
          只追加新版本、不覆写历史；生效摘要自动关联新生成计划与审片参考。规范变更仅做差异提示，绝不自动作废或阻断任何已有素材。
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="视觉规范层级">
        {(["project", "scene", "shot"] as const).map((level) => (
          <button
            key={level}
            type="button"
            data-testid={`visual-spec-scope-${level}`}
            aria-pressed={scope === level}
            disabled={loading}
            onClick={() => {
              setScope(level);
              setStatusMessage("");
              setError("");
            }}
            className={scope === level ? "btn-primary text-[11px]" : "btn-secondary text-[11px]"}
          >
            {SCOPE_LABELS[level]}
          </button>
        ))}
        {latest && (
          <span className="ml-auto inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] bg-[var(--bg-elevated)] border border-[var(--border-subtle)]">
            {isFrozen ? (
              <>
                <Lock className="w-3 h-3 text-[var(--accent-amber-text)]" />
                <span data-testid="visual-spec-frozen-badge">第 {latest.revision} 版 · 已冻结</span>
              </>
            ) : (
              <span>当前第 {latest.revision} 版</span>
            )}
          </span>
        )}
      </div>

      {!scopeId ? (
        <p className="text-[var(--text-muted)]">当前没有可选中的场次或镜头。</p>
      ) : (
        <div className="space-y-3">
          {versions.length > 0 && (
            <label className="block space-y-1">
              <span className="text-[11px] text-[var(--text-secondary)]">历史版本（只读回看 / 载入为草稿）</span>
              <select
                aria-label="查看历史版本"
                className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-base)] px-2 py-1.5 text-[12px]"
                value=""
                disabled={isFrozen}
                onChange={(e) => {
                  const rev = Number(e.target.value);
                  const found = versions.find((v) => v.revision === rev);
                  if (found) {
                    setContent(found.content);
                    setReferenceText(found.content.referenceAssetIds.join(", "));
                  }
                }}
              >
                <option value="">选择历史版本载入编辑…</option>
                {versions.map((v) => (
                  <option key={v.revision} value={v.revision}>
                    第 {v.revision} 版{v.frozen ? " [已冻结]" : ""} · {v.reason || "无变更说明"} ·{" "}
                    {v.createdAt.slice(0, 19).replace("T", " ")}
                  </option>
                ))}
              </select>
            </label>
          )}

          {isFrozen && (
            <div
              role="note"
              className="flex items-center gap-2 rounded-md border border-[var(--accent-amber-border)] bg-[var(--accent-amber-soft)] px-2.5 py-2 text-[11px] text-[var(--text-primary)]"
            >
              <Lock className="w-3.5 h-3.5 shrink-0 text-[var(--accent-amber-text)]" />
              <span>该层级视觉规范已冻结，冻结版本不可修改或覆盖。</span>
            </div>
          )}

          <div className="grid grid-cols-1 gap-2.5">
            {SPEC_FIELDS.map((field) => (
              <label key={field.key} className="block space-y-1">
                <span className="text-[11px] font-medium text-[var(--text-secondary)]">
                  {field.label}
                </span>
                <textarea
                  rows={2}
                  disabled={loading || isFrozen || isReadOnly}
                  placeholder={field.placeholder}
                  value={content[field.key]}
                  onChange={(e) => setContent({ ...content, [field.key]: e.target.value })}
                  className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-base)] px-2.5 py-1.5 text-[12px] disabled:opacity-60"
                />
              </label>
            ))}

            <label className="block space-y-1">
              <span className="text-[11px] font-medium text-[var(--text-secondary)]">
                参考素材 ID（逗号分隔）
              </span>
              <input
                type="text"
                disabled={loading || isFrozen || isReadOnly}
                value={referenceText}
                placeholder={workspace.assets[0]?.id ?? "输入作品素材 ID"}
                onChange={(e) => setReferenceText(e.target.value)}
                className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-base)] px-2.5 py-1.5 text-[12px] disabled:opacity-60"
              />
            </label>

            <label className="block space-y-1">
              <span className="text-[11px] font-medium text-[var(--text-secondary)]">
                本次变更说明
              </span>
              <input
                type="text"
                disabled={loading || isFrozen || isReadOnly}
                value={reason}
                placeholder="例如：统一夜戏冷蓝主调"
                onChange={(e) => setReason(e.target.value)}
                className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-base)] px-2.5 py-1.5 text-[12px] disabled:opacity-60"
              />
            </label>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-testid="btn-save-visual-spec"
              className="btn-primary text-[11px]"
              disabled={loading || isFrozen || isReadOnly}
              onClick={() => void handleSave(false)}
            >
              <Save className="w-3.5 h-3.5" />
              <span>保存新版本</span>
            </button>
            <button
              type="button"
              data-testid="btn-freeze-visual-spec"
              className="btn-secondary text-[11px]"
              disabled={loading || !latest || isFrozen || isReadOnly}
              onClick={() => void handleFreeze()}
            >
              <Lock className="w-3.5 h-3.5" />
              <span>冻结当前版本</span>
            </button>
          </div>

          {impact && (
            <details
              open={scope === "project"}
              className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-2.5"
              data-testid="visual-spec-impact"
            >
              <summary className="cursor-pointer font-medium text-[var(--text-primary)]">
                变更影响范围：{impact.affectedScenes.length} 个场次 · {impact.affectedShots.length} 个镜头（已有素材不作废）
              </summary>
              <p className="mt-1 text-[11px] text-[var(--text-muted)]">{impact.note}</p>
              <div className="mt-2 grid grid-cols-1 sm:grid-cols-2 gap-2 text-[11px]">
                <div>
                  <div className="font-medium text-[var(--text-secondary)] mb-1">受影响场次</div>
                  <ul className="space-y-0.5 max-h-28 overflow-auto">
                    {impact.affectedScenes.map((sc) => (
                      <li key={sc.id} className="flex items-center justify-between gap-1">
                        <span className="truncate">{sc.title}</span>
                        <span className="text-[10px] text-[var(--text-muted)] shrink-0">
                          {sc.frozen ? "已冻结" : sc.hasOwnSpec ? "含场次覆写" : "继承"}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
                <div>
                  <div className="font-medium text-[var(--text-secondary)] mb-1">受影响镜头</div>
                  <ul className="space-y-0.5 max-h-28 overflow-auto">
                    {impact.affectedShots.map((sh) => (
                      <li key={sh.id} className="flex items-center justify-between gap-1">
                        <span className="truncate">{sh.title}</span>
                        <span className="text-[10px] text-[var(--text-muted)] shrink-0">
                          {sh.existingTakeCount} 素材{sh.frozen ? " · 冻结" : ""}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              </div>
            </details>
          )}

          {effectiveSpec && activeShot && (
            <div
              className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-2.5 space-y-2"
              data-testid="visual-spec-effective"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1 font-medium text-[var(--text-primary)]">
                  <Eye className="w-3.5 h-3.5 text-[var(--accent-primary-text)]" />
                  当前镜生效规范（{activeShot.title}）
                </span>
                <code className="text-[10px] text-[var(--text-muted)]">
                  {effectiveSpec.digest.slice(0, 12)}
                </code>
              </div>
              {effectiveSpec.layers.length === 0 ? (
                <p className="text-[11px] text-[var(--text-muted)]">尚未为该镜头或其所属场次/作品配置视觉规范。</p>
              ) : (
                <div className="space-y-1 text-[11px]">
                  <div className="text-[var(--text-muted)]">
                    生效层级：
                    {effectiveSpec.layers
                      .map((l) => `${SCOPE_LABELS[l.scope]} v${l.revision}${l.frozen ? "(冻结)" : ""}`)
                      .join(" → ")}
                  </div>
                  {(["palette", "materials", "lighting", "composition"] as const).map((k) =>
                    effectiveSpec.effective[k] ? (
                      <div key={k} className="flex items-start justify-between gap-2">
                        <span className="text-[var(--text-primary)]">{effectiveSpec.effective[k]}</span>
                        <span className="text-[10px] text-[var(--text-muted)] shrink-0">
                          {effectiveSpec.fieldSources[k]
                            ? SCOPE_LABELS[effectiveSpec.fieldSources[k]!]
                            : ""}
                        </span>
                      </div>
                    ) : null,
                  )}
                  {effectiveSpec.effective.exceptions && (
                    <div className="text-[var(--text-secondary)] whitespace-pre-wrap">
                      例外：{effectiveSpec.effective.exceptions}
                    </div>
                  )}
                </div>
              )}

              {shotTakes.length > 0 && (
                <div className="pt-1.5 border-t border-[var(--border-subtle)] space-y-1">
                  <div className="text-[11px] font-medium text-[var(--text-secondary)]">
                    已有素材规范来源提示（仅提示，不作废）
                  </div>
                  {shotTakes.map((take) => {
                    const prov = provenances.find((p) => p.takeId === take.id) ?? null;
                    const advisory = evaluateTakeVisualSpecNotice({
                      currentDigest: effectiveSpec.digest,
                      currentLayerCount: effectiveSpec.layers.length,
                      provenance: prov,
                    });
                    return (
                      <div
                        key={take.id}
                        className="flex items-start gap-1.5 text-[11px] text-[var(--text-muted)]"
                      >
                        {advisory.status === "matched" ? (
                          <CheckCircle2 className="w-3.5 h-3.5 text-[var(--accent-success-text)] shrink-0 mt-0.5" />
                        ) : (
                          <ShieldAlert className="w-3.5 h-3.5 text-[var(--accent-amber-text)] shrink-0 mt-0.5" />
                        )}
                        <span>
                          {take.kind} v{take.versionNumber}：
                          {advisory.notice ?? "与当前生效规范一致"}
                        </span>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {statusMessage && (
        <p role="status" className="text-[11px] text-[var(--accent-success-text)]">
          {statusMessage}
        </p>
      )}
      {error && (
        <p role="alert" className="text-[11px] text-[var(--accent-danger-text)]">
          {error}
        </p>
      )}
    </div>
  );
}
