import { useEffect, useMemo, useState } from "react";
import { AlertTriangle, CheckCircle2, HelpCircle, Plus, ShieldAlert, Trash2 } from "lucide-react";
import {
  checkShotRelations,
  shotRelationBasis,
  SHOT_RELATION_LABELS,
  SHOT_RELATION_TYPES,
  type ShotRelation,
  type ShotRelationType,
} from "@shared/shot-relations";
import {
  SPATIAL_CHECK_STATUS_LABELS,
  SPATIAL_EVIDENCE_KINDS,
  SPATIAL_EVIDENCE_LABELS,
  type SpatialCheckStatus,
  type SpatialEvidenceKind,
} from "@shared/spatial-evidence";
import type { ProjectWorkspace, Shot } from "@shared/types/domain";
import { getDesktopClient } from "../../lib/desktop-client";
import { useStudioStore } from "../../store/useStudioStore";

type Props = {
  workspace: ProjectWorkspace;
  currentShot: Shot;
  prevShot: Shot | null;
  epShots: Shot[];
};

function badgeClass(status: SpatialCheckStatus): string {
  if (status === "pass") {
    return "bg-[var(--accent-success-soft)] text-[var(--accent-success-text)] border-[var(--accent-success-border)]";
  }
  if (status === "warning") {
    return "bg-[var(--accent-amber-soft)] text-[var(--accent-amber-text)] border-[var(--accent-amber-border)]";
  }
  if (status === "exception") {
    return "bg-[var(--accent-primary-soft)] text-[var(--accent-primary-text)] border-[var(--accent-primary-border)]";
  }
  return "bg-[var(--bg-surface)] text-[var(--text-secondary)] border-[var(--border-subtle)]";
}

export function ShotContinuityControlsRelations(props: Props) {
  return <RelationSession key={JSON.stringify([props.workspace.dirPath, props.workspace.project.id, props.currentShot.id])}
    {...props} />;
}

function RelationSession(props: Props) {
  const { workspace, currentShot, prevShot, epShots } = props;
  const showToast = useStudioStore((s) => s.showToast);
  const client = useMemo(() => getDesktopClient(), [workspace.project.id, currentShot.id]);

  const [relations, setRelations] = useState<ShotRelation[]>([]);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [loadProblem, setLoadProblem] = useState(false);
  const [formOpen, setFormOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  const defaultFromId = prevShot?.id ?? currentShot.id;
  const defaultToId = prevShot
    ? currentShot.id
    : (epShots.find((s) => s.id !== currentShot.id)?.id ?? currentShot.id);

  const [fromShotId, setFromShotId] = useState(defaultFromId);
  const [toShotId, setToShotId] = useState(defaultToId);
  const [relationType, setRelationType] = useState<ShotRelationType>("continuous_action");
  const [actionHandoff, setActionHandoff] = useState("");
  const [returnToShotId, setReturnToShotId] = useState<string>("");
  const [timeJumpLabel, setTimeJumpLabel] = useState("");
  const [intentionalException, setIntentionalException] = useState(false);
  const [exceptionReason, setExceptionReason] = useState("");
  const [evidenceKind, setEvidenceKind] = useState<SpatialEvidenceKind>("unknown");
  const [evidenceNote, setEvidenceNote] = useState("");

  useEffect(() => {
    let cancelled = false;
    void client
      .v33SpatialListShotRelations({
        projectId: workspace.project.id,
        shotId: currentShot.id,
      })
      .then((list) => {
        if (!cancelled) setRelations(list);
      })
      .catch(() => {
        if (!cancelled) setLoadProblem(true);
      });
    return () => {
      cancelled = true;
    };
  }, [workspace.project.id, currentShot.id, client]);

  const checkItems = useMemo(
    () => checkShotRelations(relations, workspace.shots),
    [relations, workspace.shots],
  );

  const shotTitleById = useMemo(
    () => new Map(workspace.shots.map((s) => [s.id, s.title])),
    [workspace.shots],
  );

  function resetForm() {
    setEditingId(null);
    setFromShotId(defaultFromId);
    setToShotId(defaultToId);
    setRelationType("continuous_action");
    setActionHandoff("");
    setReturnToShotId("");
    setTimeJumpLabel("");
    setIntentionalException(false);
    setExceptionReason("");
    setEvidenceKind("unknown");
    setEvidenceNote("");
  }

  function startEdit(rel: ShotRelation) {
    setEditingId(rel.id);
    setFromShotId(rel.fromShotId);
    setToShotId(rel.toShotId);
    setRelationType(rel.relationType);
    setActionHandoff(rel.actionHandoff);
    setReturnToShotId(rel.returnToShotId ?? "");
    setTimeJumpLabel(rel.timeJumpLabel);
    setIntentionalException(rel.intentionalException);
    setExceptionReason(rel.exceptionReason);
    setEvidenceKind(rel.evidenceKind);
    setEvidenceNote(rel.evidenceNote);
    setFormOpen(true);
  }

  async function handleSave() {
    if (busy) return;
    setBusy(true);
    try {
      const from = epShots.find(s => s.id === fromShotId), to = epShots.find(s => s.id === toShotId);
      if (!from || !to || from.orderIndex >= to.orderIndex || ![from.id,to.id,relationType === "insert" ? returnToShotId : ""].includes(currentShot.id)) {
        throw new Error("请选择包含本镜且顺序正确的前后镜。");
      }
      const back = relationType === "insert" && returnToShotId ? epShots.find(s => s.id === returnToShotId) : null;
      if (relationType === "insert" && returnToShotId && (!back || back.orderIndex <= to.orderIndex)) {
        throw new Error("回主镜必须在插镜之后。");
      }
      const saved = await client.v33SpatialSaveShotRelation({
        expectedBasis: shotRelationBasis(back ? [from, to, back] : [from, to]),
        projectId: workspace.project.id,
        id: editingId ?? undefined,
        fromShotId,
        toShotId,
        relationType,
        actionHandoff,
        returnToShotId: back?.id ?? null,
        timeJumpLabel,
        intentionalException,
        exceptionReason,
        evidenceKind,
        evidenceNote,
      });
      setRelations((prev) => {
        const exists = prev.some((r) => r.id === saved.id);
        return exists ? prev.map((r) => (r.id === saved.id ? saved : r)) : [...prev, saved];
      });
      resetForm();
      setFormOpen(false);
      showToast(`已保存镜头关系「${SHOT_RELATION_LABELS[saved.relationType]}」`);
    } catch (err) {
      showToast(`保存镜头关系失败：${err instanceof Error ? err.message : String(err)}`, 4000);
    } finally {
      setBusy(false);
    }
  }

  async function handleDelete(relationId: string) {
    if (busy) return;
    setBusy(true);
    try {
      await client.v33SpatialDeleteShotRelation({
        projectId: workspace.project.id,
        relationId,
      });
      setRelations((prev) => prev.filter((r) => r.id !== relationId));
      showToast("已删除镜头关系记录");
    } catch (err) {
      showToast(`删除失败：${err instanceof Error ? err.message : String(err)}`, 4000);
    } finally {
      setBusy(false);
    }
  }

  if (loadProblem) return <p role="alert">无法读取镜头关系，请重新打开本镜后再登记。</p>;
  const canCreate = epShots.length >= 2;

  return (
    <div
      data-testid="shot-relations-section"
      className="rounded-lg bg-[var(--bg-inset)] border border-[var(--border-subtle)] p-2 flex flex-col gap-2 text-[11px]"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium text-[var(--text-secondary)]">
          镜头关系与有意例外 ({relations.length})
        </span>
        {canCreate && (
          <button
            type="button"
            data-testid="btn-add-shot-relation"
            onClick={() => {
              if (formOpen && !editingId) {
                setFormOpen(false);
              } else {
                resetForm();
                setFormOpen(true);
              }
            }}
            className="aivora-pressable text-[10px] text-[var(--accent-primary-text)] inline-flex items-center gap-0.5 cursor-pointer"
          >
            <Plus className="w-3 h-3" />
            <span>{formOpen && !editingId ? "收起" : "登记关系"}</span>
          </button>
        )}
      </div>

      {!canCreate && (
        <p className="text-[10px] text-[var(--text-muted)]">
          本集至少需要 2 个镜头才能建立镜头关系（连续动作、反打、插镜、跳时、匹配剪辑）。
        </p>
      )}

      {formOpen && canCreate && (
        <div
          data-testid="shot-relation-form"
          className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2 flex flex-col gap-1.5"
        >
          <div className="grid grid-cols-2 gap-1.5">
            <label className="flex flex-col gap-0.5 text-[10px] text-[var(--text-muted)]">
              <span>前镜</span>
              <select
                aria-label="关系前镜"
                data-testid="shot-relation-from-select"
                value={fromShotId}
                onChange={(e) => setFromShotId(e.target.value)}
                className="input-field h-6 px-1 text-[10px]"
              >
                {epShots.map((s) => (
                  <option key={s.id} value={s.id}>{s.title}</option>
                ))}
              </select>
            </label>
            <label className="flex flex-col gap-0.5 text-[10px] text-[var(--text-muted)]">
              <span>后镜</span>
              <select
                aria-label="关系后镜"
                data-testid="shot-relation-to-select"
                value={toShotId}
                onChange={(e) => setToShotId(e.target.value)}
                className="input-field h-6 px-1 text-[10px]"
              >
                {epShots.map((s) => (
                  <option key={s.id} value={s.id}>{s.title}</option>
                ))}
              </select>
            </label>
          </div>

          <div className="grid grid-cols-2 gap-1.5">
            <label className="flex flex-col gap-0.5 text-[10px] text-[var(--text-muted)]">
              <span>关系类型</span>
              <select
                aria-label="镜头关系类型"
                data-testid="shot-relation-type-select"
                value={relationType}
                onChange={(e) => setRelationType(e.target.value as ShotRelationType)}
                className="input-field h-6 px-1 text-[10px]"
              >
                {SHOT_RELATION_TYPES.map((t) => (
                  <option key={t} value={t}>{SHOT_RELATION_LABELS[t]}</option>
                ))}
              </select>
            </label>
            <label className="flex flex-col gap-0.5 text-[10px] text-[var(--text-muted)]">
              <span>证据类型</span>
              <select
                aria-label="关系证据类型"
                data-testid="shot-relation-evidence-select"
                value={evidenceKind}
                onChange={(e) => setEvidenceKind(e.target.value as SpatialEvidenceKind)}
                className="input-field h-6 px-1 text-[10px]"
              >
                {SPATIAL_EVIDENCE_KINDS.map((k) => (
                  <option key={k} value={k}>{SPATIAL_EVIDENCE_LABELS[k]}</option>
                ))}
              </select>
            </label>
          </div>

          {relationType === "continuous_action" && (
            <input
              type="text"
              aria-label="动作衔接说明"
              data-testid="shot-relation-handoff-input"
              placeholder="填写动作衔接（例：上镜右手推门，本镜接门开跨入）"
              value={actionHandoff}
              onChange={(e) => setActionHandoff(e.target.value)}
              className="input-field h-7 px-2 text-[10px]"
            />
          )}

          {relationType === "insert" && (
            <label className="flex flex-col gap-0.5 text-[10px] text-[var(--text-muted)]">
              <span>插镜后回到主镜</span>
              <select
                aria-label="插镜回到主镜"
                data-testid="shot-relation-return-select"
                value={returnToShotId}
                onChange={(e) => setReturnToShotId(e.target.value)}
                className="input-field h-6 px-1 text-[10px]"
              >
                <option value="">未指定（将触发警告）</option>
                {epShots.map((s) => (
                  <option key={s.id} value={s.id}>{s.title}</option>
                ))}
              </select>
            </label>
          )}

          {relationType === "time_jump" && (
            <input
              type="text"
              aria-label="跳时标记"
              data-testid="shot-relation-timejump-input"
              placeholder="填写明确跳时标记（例：三天后 / 当晚）"
              value={timeJumpLabel}
              onChange={(e) => setTimeJumpLabel(e.target.value)}
              className="input-field h-7 px-2 text-[10px]"
            />
          )}

          <input
            type="text"
            aria-label="关系证据或匹配说明"
            data-testid="shot-relation-evidence-note-input"
            placeholder={relationType === "match_cut" ? "匹配依据（形状/动作/构图）" : "证据来源与画面依据（缺少时需人工复核）"}
            value={evidenceNote}
            onChange={(e) => setEvidenceNote(e.target.value)}
            className="input-field h-7 px-2 text-[10px]"
          />

          <label className="inline-flex items-center gap-1.5 text-[10px] text-[var(--text-secondary)] cursor-pointer">
            <input
              type="checkbox"
              data-testid="shot-relation-exception-checkbox"
              checked={intentionalException}
              onChange={(e) => setIntentionalException(e.target.checked)}
            />
            <span>标记为有意例外（需填写导演理由）</span>
          </label>

          {intentionalException && (
            <input
              type="text"
              aria-label="有意例外理由"
              data-testid="shot-relation-exception-reason-input"
              placeholder="填写有意打破连戏规则的理由（未填仍按警告处理）"
              value={exceptionReason}
              onChange={(e) => setExceptionReason(e.target.value)}
              className="input-field h-7 px-2 text-[10px]"
            />
          )}

          <div className="flex items-center justify-end gap-1.5 pt-1">
            <button
              type="button"
              onClick={() => {
                resetForm();
                setFormOpen(false);
              }}
              className="h-6 px-2 rounded bg-[var(--bg-inset)] border border-[var(--border-subtle)] text-[10px] text-[var(--text-secondary)] cursor-pointer"
            >
              取消
            </button>
            <button
              type="button"
              data-testid="shot-relation-save-btn"
              disabled={busy || fromShotId === toShotId}
              onClick={() => void handleSave()}
              className="h-6 px-2.5 rounded bg-[var(--accent-primary)] text-white text-[10px] font-medium cursor-pointer disabled:opacity-50"
            >
              {editingId ? "更新关系" : "保存关系"}
            </button>
          </div>
        </div>
      )}

      {relations.length > 0 && (
        <div className="flex flex-col gap-1.5">
          {relations.map((rel) => {
            const relChecks = checkItems.filter((c) => c.relationId === rel.id);
            const from = epShots.find(s => s.id === rel.fromShotId), to = epShots.find(s => s.id === rel.toShotId);
            return (
              <div
                key={rel.id}
                data-testid={`shot-relation-card-${rel.id}`}
                className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2 flex flex-col gap-1"
              >
                <div className="flex items-center justify-between gap-1.5">
                  <span className="font-medium text-[var(--text-primary)] truncate">
                    {SHOT_RELATION_LABELS[rel.relationType]} ·{" "}
                    {shotTitleById.get(rel.fromShotId) ?? rel.fromShotId} →{" "}
                    {shotTitleById.get(rel.toShotId) ?? rel.toShotId}
                  </span>
                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      onClick={() => startEdit(rel)}
                      className="text-[10px] text-[var(--accent-primary-text)] hover:underline cursor-pointer"
                    >
                      编辑
                    </button>
                    <button
                      type="button"
                      aria-label="删除镜头关系"
                      onClick={() => void handleDelete(rel.id)}
                      className="p-0.5 rounded hover:bg-[var(--bg-hover)] text-[var(--text-muted)] cursor-pointer"
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                  </div>
                </div>
                <p>前镜出态 · {from?.performanceSheet?.endingState || "未知"} → 后镜入态 · {to?.performanceSheet?.openingState || "未知"}</p>
                <p>{SPATIAL_EVIDENCE_LABELS[rel.evidenceKind]} · {rel.evidenceNote || "未填写依据"} · {rel.updatedAt.slice(0, 19)} UTC</p>
                {rel.intentionalException && <p>例外记录 · {rel.exceptionReason || "缺少理由"}</p>}
                {relChecks.map((chk, idx) => (
                  <div
                    key={`${chk.code}-${idx}`}
                    data-testid={`shot-relation-check-${chk.status}`}
                    className={`rounded border px-1.5 py-1 text-[10px] leading-relaxed flex items-start gap-1 ${badgeClass(chk.status)}`}
                  >
                    {chk.status === "pass" ? (
                      <CheckCircle2 className="w-3 h-3 shrink-0 mt-0.5" />
                    ) : chk.status === "warning" ? (
                      <AlertTriangle className="w-3 h-3 shrink-0 mt-0.5" />
                    ) : chk.status === "exception" ? (
                      <ShieldAlert className="w-3 h-3 shrink-0 mt-0.5" />
                    ) : (
                      <HelpCircle className="w-3 h-3 shrink-0 mt-0.5" />
                    )}
                    <span>
                      [{SPATIAL_CHECK_STATUS_LABELS[chk.status]}] {chk.reason}
                    </span>
                  </div>
                ))}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
