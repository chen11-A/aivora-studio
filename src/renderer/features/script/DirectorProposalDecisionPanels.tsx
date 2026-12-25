import type {
  DirectorCharacterDisambiguationIssue,
  DirectorCharacterResolution,
  DirectorDialogueInspection,
  DirectorMergeInspection,
  DirectorNormalizationItem,
} from "@shared/director-v33-types";
import { AlertTriangle, CheckCircle2, RefreshCw, ShieldAlert, UserCheck } from "lucide-react";

export function DirectorFieldConflictsPanel(props: {
  merge: DirectorMergeInspection;
  shotFieldChoices: Record<string, "keep" | "proposal">;
  onChangeChoice: (key: string, choice: "keep" | "proposal") => void;
}) {
  const { merge, shotFieldChoices, onChangeChoice } = props;
  if (!merge.dependencyChanged && !merge.mergeError && merge.conflicts.length === 0) {
    return null;
  }

  const remainingUnchosen = merge.conflicts.filter((item) => !shotFieldChoices[item.key]).length;

  return (
    <section
      aria-label="镜头字段三方冲突"
      data-testid="director-field-conflicts-panel"
      className="rounded-xl border border-[var(--accent-amber-border)] bg-[var(--accent-amber-soft)]/50 p-3.5 flex flex-col gap-2.5 text-[12px]"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="font-semibold text-[var(--text-primary)] flex items-center gap-1.5">
          <AlertTriangle className="w-4 h-4 text-[var(--accent-amber-text)] shrink-0" />
          <span>字段级三方冲突核对（基线提案 / 作者后续修改 / 新提案）</span>
        </div>
        {merge.conflicts.length > 0 && (
          <span
            data-testid="field-conflicts-remaining"
            className={`px-2 py-0.5 rounded text-[11px] font-medium ${
              remainingUnchosen === 0
                ? "bg-[var(--accent-success-soft)] text-[var(--accent-success-text)]"
                : "bg-[var(--accent-danger-soft)] text-[var(--accent-danger-text)]"
            }`}
          >
            {remainingUnchosen === 0
              ? `全部 ${merge.conflicts.length} 项冲突已选择`
              : `还有 ${remainingUnchosen}/${merge.conflicts.length} 项未选择（未全选禁止采纳）`}
          </span>
        )}
      </div>

      {merge.mergeError && (
        <div
          role="alert"
          data-testid="director-merge-error"
          className="rounded-lg bg-[var(--accent-danger-soft)] border border-[var(--accent-danger-border)] px-3 py-2 text-[11px] text-[var(--accent-danger-text)]"
        >
          {merge.mergeError}
        </div>
      )}

      {merge.preservedAuthorEdits.length > 0 && (
        <div
          data-testid="director-preserved-edits"
          className="rounded-lg bg-[var(--accent-success-soft)] border border-[var(--accent-success-border)] px-3 py-1.5 text-[11px] text-[var(--accent-success-ink)]"
        >
          无冲突的作者后续修改已自动保留（{merge.preservedAuthorEdits.length} 项）：
          {merge.preservedAuthorEdits
            .slice(0, 4)
            .map((e) => `${e.shotTitle}·${e.fieldLabel}`)
            .join("、")}
          {merge.preservedAuthorEdits.length > 4 ? " 等" : ""}
        </div>
      )}

      {merge.conflicts.map((item) => {
        const chosen = shotFieldChoices[item.key];
        return (
          <fieldset
            key={item.key}
            data-testid={`field-conflict-${item.key}`}
            className="rounded-lg bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-3 flex flex-col gap-2"
          >
            <legend className="px-1 text-[12px] font-semibold text-[var(--text-primary)]">
              {item.shotTitle} · {item.fieldLabel}（{item.field}）
            </legend>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 text-[11px]">
              <div className="rounded bg-[var(--bg-inset)] border border-[var(--border-subtle)] p-2">
                <div className="text-[10px] font-semibold text-[var(--text-muted)] mb-0.5">
                  ① 基线提案
                </div>
                <div className="text-[var(--text-secondary)] break-words">{item.baselineDisplay}</div>
              </div>
              <div className="rounded bg-[var(--accent-primary-soft)]/50 border border-[var(--accent-primary-border)] p-2">
                <div className="text-[10px] font-semibold text-[var(--accent-primary-text)] mb-0.5">
                  ② 作者后续修改
                </div>
                <div className="text-[var(--text-primary)] break-words">{item.currentDisplay}</div>
              </div>
              <div className="rounded bg-[var(--accent-amber-soft)]/60 border border-[var(--accent-amber-border)] p-2">
                <div className="text-[10px] font-semibold text-[var(--accent-amber-text)] mb-0.5">
                  ③ 新提案
                </div>
                <div className="text-[var(--text-primary)] break-words">{item.proposedDisplay}</div>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-4 pt-1 text-[11px]">
              <label className="inline-flex items-center gap-1.5 cursor-pointer font-medium text-[var(--text-primary)]">
                <input
                  type="radio"
                  name={`conflict-${item.key}`}
                  data-testid={`conflict-choice-keep-${item.key}`}
                  checked={chosen === "keep"}
                  onChange={() => onChangeChoice(item.key, "keep")}
                />
                <span>保留作者修改（{item.currentDisplay}）</span>
              </label>
              <label className="inline-flex items-center gap-1.5 cursor-pointer font-medium text-[var(--text-primary)]">
                <input
                  type="radio"
                  name={`conflict-${item.key}`}
                  data-testid={`conflict-choice-proposal-${item.key}`}
                  checked={chosen === "proposal"}
                  onChange={() => onChangeChoice(item.key, "proposal")}
                />
                <span>采用新提案（{item.proposedDisplay}）</span>
              </label>
            </div>
          </fieldset>
        );
      })}
    </section>
  );
}

export function DirectorNormalizationsPanel(props: {
  items: DirectorNormalizationItem[];
}) {
  const { items } = props;
  if (items.length === 0) return null;

  return (
    <section
      aria-label="镜头参数规范化差异"
      data-testid="director-normalizations-panel"
      className="rounded-xl border border-[var(--accent-amber-border)] bg-[var(--accent-amber-soft)]/60 p-3 flex flex-col gap-2 text-[11px]"
    >
      <div className="font-semibold text-[var(--accent-amber-ink)] flex items-center gap-1.5">
        <AlertTriangle className="w-3.5 h-3.5 text-[var(--accent-amber-text)] shrink-0" />
        <span>
          检测到 {items.length} 项不支持的景别/运镜/时长建议已被规范化（需在底部勾选确认后才可采纳）
        </span>
      </div>
      <div className="flex flex-col gap-1.5">
        {items.map((item, idx) => (
          <div
            key={`${item.flatShotIndex}-${item.fieldLabel}-${idx}`}
            data-testid={`normalization-item-${idx}`}
            className="rounded-lg bg-[var(--bg-surface)] border border-[var(--border-subtle)] px-2.5 py-1.5 flex flex-wrap items-center justify-between gap-2"
          >
            <span className="font-medium text-[var(--text-primary)]">
              {item.shotTitle} · {item.fieldLabel}
            </span>
            <span className="text-[var(--text-secondary)]">
              原值：<strong className="text-[var(--accent-danger-text)]">{item.originalValue}</strong>
              {" → "}
              替代值：<strong className="text-[var(--accent-primary-text)]">{item.replacementValue}</strong>
              <span className="ml-1.5 text-[var(--text-muted)]">（{item.reason}）</span>
            </span>
          </div>
        ))}
      </div>
    </section>
  );
}

export function DirectorCharacterDisambiguationPanel(props: {
  issues: DirectorCharacterDisambiguationIssue[];
  resolutions: Record<string, DirectorCharacterResolution>;
  validationPassed: boolean;
  validationError: string | null;
  revalidating: boolean;
  onChangeResolution: (name: string, next: DirectorCharacterResolution) => void;
  onRevalidate: () => void;
}) {
  const {
    issues,
    resolutions,
    validationPassed,
    validationError,
    revalidating,
    onChangeResolution,
    onRevalidate,
  } = props;
  if (issues.length === 0) return null;

  return (
    <section
      aria-label="角色身份消歧"
      data-testid="director-character-disambiguation-panel"
      className="rounded-xl border border-[var(--accent-danger-border)] bg-[var(--accent-danger-soft)]/40 p-3.5 flex flex-col gap-2.5 text-[12px]"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="font-semibold text-[var(--text-primary)] flex items-center gap-1.5">
          <UserCheck className="w-4 h-4 text-[var(--accent-danger-text)] shrink-0" />
          <span>角色身份与出处消歧（选择后重新校验通过方可采纳）</span>
        </div>
        <button
          type="button"
          data-testid="btn-revalidate-disambiguation"
          disabled={revalidating}
          onClick={onRevalidate}
          className="btn-secondary h-7 px-2.5 text-[11px]"
        >
          <RefreshCw className={`w-3 h-3 ${revalidating ? "animate-spin" : ""}`} />
          <span>{revalidating ? "正在校验…" : "重新校验"}</span>
        </button>
      </div>

      <div
        data-testid="disambig-validation-status"
        className={`rounded-lg px-2.5 py-1.5 text-[11px] flex items-center gap-1.5 border ${
          validationPassed
            ? "bg-[var(--accent-success-soft)] border-[var(--accent-success-border)] text-[var(--accent-success-ink)]"
            : "bg-[var(--accent-amber-soft)] border-[var(--accent-amber-border)] text-[var(--accent-amber-ink)]"
        }`}
      >
        {validationPassed ? (
          <>
            <CheckCircle2 className="w-3.5 h-3.5 text-[var(--accent-success-text)] shrink-0" />
            <span>角色消歧校验已通过，可以采纳提案。</span>
          </>
        ) : (
          <>
            <ShieldAlert className="w-3.5 h-3.5 text-[var(--accent-amber-text)] shrink-0" />
            <span>{validationError || "请为下方每项角色身份冲突完成选择并等待校验通过。"}</span>
          </>
        )}
      </div>

      {issues.map((issue) => {
        const current = resolutions[issue.name];
        const action = current?.action ?? "";
        const firstExistingCharId = issue.availableCharacters[0]?.id ?? "";

        return (
          <fieldset
            key={issue.name}
            data-testid={`disambig-issue-${issue.name}`}
            className="rounded-lg bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-3 flex flex-col gap-2 text-[11px]"
          >
            <legend className="px-1 text-[12px] font-semibold text-[var(--text-primary)]">
              「{issue.name}」 ·{" "}
              {issue.kind === "collides_with_non_character"
                ? "与道具/场景同名"
                : issue.kind === "duplicate_character_asset"
                  ? "存在多个同名角色"
                  : issue.kind === "invalid_speaker_id"
                    ? "说话人 ID 无效"
                    : "缺少原文依据"}
            </legend>
            <div className="text-[var(--text-secondary)]">
              {issue.reason}
              {issue.collidingAssets.length > 0 && (
                <span className="ml-1 text-[var(--text-muted)]">
                  （已有：
                  {issue.collidingAssets
                    .map((a) => `${a.kind === "prop" ? "道具" : a.kind === "scene" ? "场景" : "角色"}「${a.name}」`)
                    .join("、")}
                  ）
                </span>
              )}
            </div>

            <div className="flex flex-col gap-2 pt-1">
              {/* 1. Bind to existing character */}
              <div className="flex flex-wrap items-center gap-2">
                <label className="inline-flex items-center gap-1.5 cursor-pointer">
                  <input
                    type="radio"
                    name={`disambig-${issue.name}`}
                    data-testid={`disambig-action-bind-${issue.name}`}
                    disabled={issue.availableCharacters.length === 0}
                    checked={action === "bind_existing"}
                    onChange={() =>
                      onChangeResolution(issue.name, {
                        action: "bind_existing",
                        targetAssetId:
                          current?.action === "bind_existing"
                            ? current.targetAssetId
                            : firstExistingCharId,
                      })
                    }
                  />
                  <span>绑定到已有角色</span>
                </label>
                {issue.availableCharacters.length === 0 ? (
                  <span className="text-[var(--text-muted)]">（当前作品尚无可选已有角色）</span>
                ) : (
                  <select
                    aria-label={`为 ${issue.name} 选择已有角色`}
                    data-testid={`disambig-bind-select-${issue.name}`}
                    disabled={action !== "bind_existing"}
                    value={current?.action === "bind_existing" ? current.targetAssetId : firstExistingCharId}
                    onChange={(e) =>
                      onChangeResolution(issue.name, {
                        action: "bind_existing",
                        targetAssetId: e.target.value,
                      })
                    }
                    className="rounded border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-2 py-1 text-[11px]"
                  >
                    {issue.availableCharacters.map((ch) => (
                      <option key={ch.id} value={ch.id}>
                        {ch.name}（{ch.id.slice(0, 8)}）
                      </option>
                    ))}
                  </select>
                )}
              </div>

              {/* 2. Create character with explicit provenance */}
              <div className="flex flex-col gap-1.5">
                <label className="inline-flex items-center gap-1.5 cursor-pointer">
                  <input
                    type="radio"
                    name={`disambig-${issue.name}`}
                    data-testid={`disambig-action-create-${issue.name}`}
                    checked={action === "create_character"}
                    onChange={() =>
                      onChangeResolution(issue.name, {
                        action: "create_character",
                        provenance: current?.action === "create_character" ? current.provenance : "",
                        newName: current?.action === "create_character" ? current.newName : undefined,
                      })
                    }
                  />
                  <span>新建角色（需填写原文/创作出处）</span>
                </label>
                {action === "create_character" && (
                  <div className="pl-5 flex flex-col sm:flex-row gap-2">
                    <input
                      type="text"
                      data-testid={`disambig-provenance-${issue.name}`}
                      value={current?.action === "create_character" ? current.provenance : ""}
                      onChange={(e) =>
                        onChangeResolution(issue.name, {
                          action: "create_character",
                          provenance: e.target.value,
                          newName: current?.action === "create_character" ? current.newName : undefined,
                        })
                      }
                      placeholder="必填：填写出处依据（如：原文第2段隐含人物 / 作者设定）"
                      className="flex-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-2 py-1 text-[11px]"
                    />
                    <input
                      type="text"
                      data-testid={`disambig-newname-${issue.name}`}
                      value={current?.action === "create_character" ? (current.newName ?? "") : ""}
                      onChange={(e) =>
                        onChangeResolution(issue.name, {
                          action: "create_character",
                          provenance: current?.action === "create_character" ? current.provenance : "",
                          newName: e.target.value || undefined,
                        })
                      }
                      placeholder="可选：新角色名（同名碰撞时建议区分）"
                      className="sm:w-52 rounded border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-2 py-1 text-[11px]"
                    />
                  </div>
                )}
              </div>

              {/* 3. Reclassify to prop or scene */}
              <div className="flex flex-wrap items-center gap-2">
                <label className="inline-flex items-center gap-1.5 cursor-pointer">
                  <input
                    type="radio"
                    name={`disambig-${issue.name}`}
                    data-testid={`disambig-action-reclassify-${issue.name}`}
                    checked={action === "reclassify"}
                    onChange={() =>
                      onChangeResolution(issue.name, {
                        action: "reclassify",
                        targetKind:
                          current?.action === "reclassify"
                            ? current.targetKind
                            : issue.collidingAssets[0]?.kind === "scene"
                              ? "scene"
                              : "prop",
                      })
                    }
                  />
                  <span>改为道具或场景</span>
                </label>
                <select
                  aria-label={`将 ${issue.name} 改为道具或场景`}
                  data-testid={`disambig-reclassify-kind-${issue.name}`}
                  disabled={action !== "reclassify"}
                  value={current?.action === "reclassify" ? current.targetKind : "prop"}
                  onChange={(e) =>
                    onChangeResolution(issue.name, {
                      action: "reclassify",
                      targetKind: e.target.value as "prop" | "scene",
                    })
                  }
                  className="rounded border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-2 py-1 text-[11px]"
                >
                  <option value="prop">道具（prop）</option>
                  <option value="scene">场景（scene）</option>
                </select>
              </div>

              {/* 4. Remove */}
              <label className="inline-flex items-center gap-1.5 cursor-pointer">
                <input
                  type="radio"
                  name={`disambig-${issue.name}`}
                  data-testid={`disambig-action-remove-${issue.name}`}
                  checked={action === "remove"}
                  onChange={() => onChangeResolution(issue.name, { action: "remove" })}
                />
                <span>移除该角色引用（不创建资产）</span>
              </label>
            </div>
          </fieldset>
        );
      })}
    </section>
  );
}

export function DirectorDialogueAdaptationPanel(props: {
  dialogueStatus: DirectorDialogueInspection;
}) {
  const { dialogueStatus } = props;
  if (dialogueStatus.items.length === 0) return null;

  return (
    <section
      aria-label="对白改编与批准状态"
      data-testid="director-dialogue-adaptation-panel"
      className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-3 flex flex-col gap-2 text-[11px]"
    >
      <div className="font-semibold text-[var(--text-primary)] flex items-center justify-between gap-2">
        <span>对白原文核验与改编批准状态（重复对白 / 跨镜拆句 / 批准失效）</span>
        {dialogueStatus.hasInvalidatedApprovals && (
          <span className="px-1.5 py-0.5 rounded bg-[var(--accent-danger-soft)] text-[var(--accent-danger-text)]">
            含已失效批准
          </span>
        )}
      </div>
      <div className="flex flex-col gap-1.5">
        {dialogueStatus.items.map((item, idx) => {
          const toneClass =
            item.status === "wrong_speaker" || item.status === "invalidated"
              ? "bg-[var(--accent-danger-soft)] border-[var(--accent-danger-border)] text-[var(--accent-danger-ink)]"
              : item.status === "needs_approval"
                ? "bg-[var(--accent-amber-soft)] border-[var(--accent-amber-border)] text-[var(--accent-amber-ink)]"
                : "bg-[var(--accent-success-soft)] border-[var(--accent-success-border)] text-[var(--accent-success-ink)]";
          const statusLabel =
            item.status === "wrong_speaker"
              ? "说话人错误（阻断）"
              : item.status === "invalidated"
                ? "原改编批准已失效"
                : item.status === "needs_approval"
                  ? "需确认改编"
                  : item.status === "valid"
                    ? "改编批准有效"
                    : "重复对白已核验";

          return (
            <div
              key={`${item.shotIndex}-${item.status}-${idx}`}
              data-testid={`dialogue-status-item-${item.shotIndex}-${item.status}`}
              className={`rounded-lg border px-2.5 py-1.5 flex flex-col gap-0.5 ${toneClass}`}
            >
              <div className="flex flex-wrap items-center justify-between gap-1.5 font-medium">
                <span>
                  {item.shotTitle}
                  {item.paragraphIndex !== null ? ` · 原文第 ${item.paragraphIndex + 1} 段` : ""}
                </span>
                <div className="flex items-center gap-1">
                  {item.isCrossShotSplit && (
                    <span className="px-1.5 py-0.5 rounded bg-[var(--bg-surface)] text-[10px]">
                      跨镜拆句
                    </span>
                  )}
                  {item.isRepeatedDialogue && (
                    <span className="px-1.5 py-0.5 rounded bg-[var(--bg-surface)] text-[10px]">
                      重复对白
                    </span>
                  )}
                  <span className="px-1.5 py-0.5 rounded bg-[var(--bg-surface)] text-[10px] font-semibold">
                    {statusLabel}
                  </span>
                </div>
              </div>
              <div>{item.message}</div>
              {item.reason && <div className="opacity-90">原因：{item.reason}</div>}
              {item.approvedAt && (
                <div className="text-[10px] opacity-80">原批准时间：{item.approvedAt}</div>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}
