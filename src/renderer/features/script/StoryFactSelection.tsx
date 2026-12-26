import { StoryFlashbacks } from "./StoryFlashbacks";
import { AlertTriangle, BookOpenCheck, CheckCircle2, GitBranch, History, Plus, RefreshCw } from "lucide-react";
import { storyFactPromptRecord } from "../../../shared/story-fact-prompt";
import type { StoryFactKind } from "../../../shared/types/story-facts";
import { useStoryFactSelectionPanel, KIND_LABELS } from "./useStoryFactSelectionPanel";

export function StoryFactSelectionPanel(props: Parameters<typeof useStoryFactSelectionPanel>[0]) {
  const model = useStoryFactSelectionPanel(props);
  if (!model) return <p className="text-[12px] text-[var(--text-muted)]">请先打开作品以管理跨集故事事实。</p>;
  const {
    onChange, workspace, activeShot, branches, branch, setBranch, beforeOrderInput,
    setBeforeOrderInput, projection, binding, selectedIds, loading, statusMessage, error,
    supersedesId, setSupersedesId, storyOrder, setStoryOrder, kind, setKind, subject, setSubject,
    object, setObject, holder, setHolder, fromHolder, setFromHolder, knowersText, setKnowersText,
    sourceEpisodeId, setSourceEpisodeId, evidence, setEvidence, ackReasons, setAckReasons,
    loadFacts, handleToggleSelect, handleSubmitEvent, startRevision, handleBindActiveShot,
    handleAckException, labelEntity, labelEpisode, labelScene,
  } = model;
  const roleEvent = kind === "character_emotion" || kind === "character_relation";
  const choices = workspace.assets.filter(a => a.kind === "character").map(a => <option key={a.id} value={a.id}>{a.name}</option>);

  return (
    <div className="space-y-4 text-[12px]" data-testid="story-fact-selection">
      <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3 space-y-2">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 font-semibold text-[var(--text-primary)]">
            <GitBranch className="w-3.5 h-3.5 text-[var(--accent-primary-text)]" />
            <span>跨集故事事实与分支时间点投影</span>
          </div>
          <button type="button" className="btn-secondary text-[11px]" disabled={loading}
            onClick={() => void loadFacts()}
          >
            <RefreshCw className={`w-3 h-3 ${loading ? "animate-spin" : ""}`} />
            <span>刷新</span>
          </button>
        </div>
        <p className="text-[11px] text-[var(--text-muted)]">
          谎言不使角色知情成立；闪回不改变当前道具持有。每条持有与知情结论均可追溯至分集/场次与出处；冲突仅作非阻断提示，作者可确认为例外。
        </p>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          <label className="block space-y-1">
            <span className="text-[11px] text-[var(--text-secondary)]">故事分支</span>
            <input
              type="text"
              aria-label="故事分支"
              list="story-fact-branch-list"
              value={branch}
              onChange={(e) => setBranch(e.target.value)}
              className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-base)] px-2 py-1 text-[12px]"
            />
            <datalist id="story-fact-branch-list">
              {branches.map((b) => (
                <option key={b} value={b} />
              ))}
            </datalist>
          </label>
          <label className="block space-y-1">
            <span className="text-[11px] text-[var(--text-secondary)]">
              投影时间点 beforeOrder（留空表示全部）
            </span>
            <input
              type="number"
              min={0}
              aria-label="投影时间点"
              placeholder="例如：30（只投影序 < 30 的事件）"
              value={beforeOrderInput}
              onChange={(e) => setBeforeOrderInput(e.target.value)}
              className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-base)] px-2 py-1 text-[12px]"
            />
          </label>
        </div>
      </div>

      {/* Projected State & Provenance */}
      {projection && (
        <div className="space-y-3" data-testid="story-fact-projection">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
            <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-2.5 space-y-1.5">
              <div className="font-medium text-[var(--text-primary)]">
                道具当前持有推导（{projection.props.length}）
              </div>
              {projection.props.length === 0 ? (
                <p className="text-[11px] text-[var(--text-muted)]">当前时间点尚无道具持有记录。</p>
              ) : (
                <ul className="space-y-1.5 text-[11px]">
                  {projection.props.map((prop) => (
                    <li
                      key={prop.object}
                      className="rounded border border-[var(--border-subtle)] bg-[var(--bg-base)] p-2 space-y-0.5"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-medium text-[var(--text-primary)]">
                          {labelEntity(prop.object)} →{" "}
                          {prop.holder ? labelEntity(prop.holder) : "冲突/未知"}
                        </span>
                        <span className="text-[10px] text-[var(--text-muted)]">
                          {prop.status === "conflict"
                            ? "冲突"
                            : prop.returned
                              ? "已归还"
                              : prop.status === "known"
                                ? "已确认"
                                : "待复核"}
                        </span>
                      </div>
                      <div className="text-[10px] text-[var(--text-muted)]">
                        出处：{labelEpisode(prop.provenance.sourceEpisodeId)} /{" "}
                        {labelScene(prop.provenance.sourceSceneId)} · 序#{prop.provenance.storyOrder} ·{" "}
                        「{prop.provenance.evidence}」
                      </div>
                      {prop.trail.length > 1 && (
                        <div className="text-[10px] text-[var(--text-muted)]">
                          流转链：{prop.trail.map((t) => `#${t.storyOrder}:${t.kind}`).join(" → ")}
                        </div>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-2.5 space-y-1.5">
              <div className="font-medium text-[var(--text-primary)]">
                角色知情状态推导（{projection.knowledge.length}）
              </div>
              {projection.knowledge.length === 0 ? (
                <p className="text-[11px] text-[var(--text-muted)]">当前时间点尚无角色知情记录。</p>
              ) : (
                <ul className="space-y-1.5 text-[11px]">
                  {projection.knowledge.map((item) => (
                    <li
                      key={`${item.character}:${item.subject}`}
                      className="rounded border border-[var(--border-subtle)] bg-[var(--bg-base)] p-2 space-y-0.5"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-medium text-[var(--text-primary)]">
                          {labelEntity(item.character)} · {item.subject}
                        </span>
                        <span
                          className={`text-[10px] ${
                            item.knowsTruth
                              ? "text-[var(--accent-success-text)]"
                              : "text-[var(--accent-amber-text)]"
                          }`}
                        >
                          {item.knowsTruth
                            ? "知情成立"
                            : item.status === "deceived"
                              ? "仅听过谎言（知情不成立）"
                              : "未知"}
                        </span>
                      </div>
                      <div className="text-[10px] text-[var(--text-muted)]">
                        出处：{labelEpisode(item.provenance.sourceEpisodeId)} /{" "}
                        {labelScene(item.provenance.sourceSceneId)} · 序#{item.provenance.storyOrder} ·{" "}
                        「{item.provenance.evidence}」
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>

          <StoryFlashbacks projection={projection} labelEntity={labelEntity} />

          {/* Active Events + Revision + Opt-in Context Selection */}
          <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-2.5 space-y-1.5">
            <div className="font-medium text-[var(--text-primary)]">
              活跃事件台账（{projection.allActiveEvents.length}）
            </div>
            {projection.emotions?.map(e => <p key={e.sourceId}>{labelEntity(e.subjectCharacterId)} · {e.emotionKey} · {e.stateLabel}</p>)}
            {projection.relations?.map(e => <p key={e.sourceId}>{labelEntity(e.fromCharacterId)} → {labelEntity(e.toCharacterId)} · {e.relationKey} · {e.stateLabel}</p>)}
            {projection.allActiveEvents.length === 0 ? (
              <p className="text-[11px] text-[var(--text-muted)]">该分支暂无事件，可在下方录入。</p>
            ) : (
              <ul className="space-y-1.5 max-h-48 overflow-auto">
                {projection.allActiveEvents.map((ev) => (
                  <li
                    key={ev.id}
                    className="flex items-start justify-between gap-2 rounded border border-[var(--border-subtle)] bg-[var(--bg-base)] p-2 text-[11px]"
                  >
                    <label className="flex items-start gap-2 min-w-0 flex-1">
                      {onChange && (
                        <input
                          type="checkbox"
                          checked={selectedIds.includes(ev.id)}
                          disabled={
                            ev.stale ||
                            (selectedIds.length >= 20 && !selectedIds.includes(ev.id))
                          }
                          onChange={() => handleToggleSelect(ev)}
                          className="mt-0.5"
                        />
                      )}
                      <div className="min-w-0">
                        <div className="font-medium text-[var(--text-primary)]">
                          序#{ev.storyOrder} · {KIND_LABELS[ev.event.kind]}
                          {ev.stale && (
                            <span className="ml-1.5 text-[10px] text-[var(--accent-amber-text)]">
                              来源文本已变化
                            </span>
                          )}
                        </div>
                        <div className="text-[10px] text-[var(--text-muted)] break-all">
                          {JSON.stringify(storyFactPromptRecord(ev, workspace.assets))}
                        </div>
                      </div>
                    </label>
                    <button
                      type="button"
                      className="btn-secondary text-[10px] shrink-0"
                      onClick={() => startRevision(ev)}
                    >
                      修订
                    </button>
                  </li>
                ))}
              </ul>
            )}

            {projection.history.length > 0 && (
              <details className="pt-1 text-[11px]">
                <summary className="cursor-pointer text-[var(--text-muted)] inline-flex items-center gap-1">
                  <History className="w-3 h-3" />
                  已修订历史版本（{projection.history.length}）
                </summary>
                <ul className="mt-1 space-y-1 text-[10px] text-[var(--text-muted)]">
                  {projection.history.map((h) => (
                    <li key={h.id}>
                      序#{h.storyOrder} · {h.event.kind} · 「{h.event.evidence}」（已被 {h.supersededBy} 替代）
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </div>
        </div>
      )}

      {/* Shot Binding & Exception Acknowledgement */}
      {activeShot && (
        <div
          className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-2.5 space-y-2"
          data-testid="story-fact-binding-box"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1 font-medium text-[var(--text-primary)]">
              <BookOpenCheck className="w-3.5 h-3.5 text-[var(--accent-primary-text)]" />
              当前镜事实检查绑定（{activeShot.title}）
            </span>
            <button
              type="button"
              data-testid="btn-bind-story-fact"
              className="btn-secondary text-[11px]"
              disabled={loading}
              onClick={() => void handleBindActiveShot()}
            >
              绑定当前分支与时间点
            </button>
          </div>

          {binding ? (
            <div className="space-y-1.5 text-[11px]">
              <div className="flex items-center gap-1.5">
                {binding.status === "notice" ? (
                  <AlertTriangle className="w-3.5 h-3.5 text-[var(--accent-amber-text)] shrink-0" />
                ) : (
                  <CheckCircle2 className="w-3.5 h-3.5 text-[var(--accent-success-text)] shrink-0" />
                )}
                <span>
                  分支「{binding.branch}」· 序 &lt; {binding.beforeOrder}：{binding.message}
                </span>
              </div>
              {binding.conflicts.map((conflict) => (
                <div
                  key={conflict.key}
                  className="rounded border border-[var(--border-subtle)] bg-[var(--bg-base)] p-2 space-y-1"
                >
                  <p className="text-[var(--text-primary)]">{conflict.summary}</p>
                  {conflict.acknowledged ? (
                    <div className="flex items-center justify-between gap-2 text-[10px] text-[var(--accent-success-text)]">
                      <span>已确认为作者例外：{conflict.acknowledgedReason}</span>
                      <button
                        type="button"
                        className="underline cursor-pointer"
                        onClick={() => void handleAckException(conflict.key, true)}
                      >
                        撤销例外
                      </button>
                    </div>
                  ) : (
                    <div className="flex items-center gap-1.5">
                      <input
                        type="text"
                        placeholder="例外原因（如：剧情倒叙/角色反讽）"
                        value={ackReasons[conflict.key] ?? ""}
                        onChange={(e) =>
                          setAckReasons({ ...ackReasons, [conflict.key]: e.target.value })
                        }
                        className="flex-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-0.5 text-[11px]"
                      />
                      <button
                        type="button"
                        data-testid={`btn-ack-exception-${conflict.key}`}
                        className="btn-secondary text-[10px]"
                        disabled={loading}
                        onClick={() => void handleAckException(conflict.key, false)}
                      >
                        确认为作者例外
                      </button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          ) : (
            <p className="text-[11px] text-[var(--text-muted)]">当前镜头尚未绑定故事事实时间点；绑定后计划生成将自动给出非阻断提示。
            </p>
          )}
        </div>
      )}

      {/* Event Entry / Revision Form */}
      <div
        className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3 space-y-2"
        data-testid="story-fact-entry-form"
      >
        <div className="flex items-center justify-between">
          <span className="font-medium text-[var(--text-primary)]">
            {supersedesId ? `修订事件 (${supersedesId})` : "录入新故事事实事件"}
          </span>
          {supersedesId && (
            <button
              type="button"
              className="text-[11px] underline text-[var(--text-muted)] cursor-pointer"
              onClick={() => setSupersedesId(null)}
            >
              取消修订
            </button>
          )}
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
          <label className="block space-y-1">
            <span className="text-[11px] text-[var(--text-secondary)]">事件类型</span>
            <select
              aria-label="事件类型"
              value={kind}
              onChange={(e) => setKind(e.target.value as StoryFactKind)}
              className="w-full rounded border border-[var(--border-subtle)] bg-[var(--bg-base)] px-2 py-1 text-[12px]"
            >
              {(Object.keys(KIND_LABELS) as StoryFactKind[]).map((k) => (
                <option key={k} value={k}>
                  {KIND_LABELS[k]}
                </option>
              ))}
            </select>
          </label>
          <label className="block space-y-1">
            <span className="text-[11px] text-[var(--text-secondary)]">故事顺序 (storyOrder)</span>
            <input
              type="number"
              min={0}
              aria-label="故事顺序"
              disabled={Boolean(supersedesId)}
              value={storyOrder}
              onChange={(e) => setStoryOrder(e.target.value)}
              className="w-full rounded border border-[var(--border-subtle)] bg-[var(--bg-base)] px-2 py-1 text-[12px] disabled:opacity-60"
            />
          </label>
          <label className="block space-y-1">
            <span className="text-[11px] text-[var(--text-secondary)]">来源分集</span>
            <select
              aria-label="来源分集"
              value={sourceEpisodeId}
              onChange={(e) => setSourceEpisodeId(e.target.value)}
              className="w-full rounded border border-[var(--border-subtle)] bg-[var(--bg-base)] px-2 py-1 text-[12px]"
            >
              {workspace.episodes.map((ep) => (
                <option key={ep.id} value={ep.id}>
                  {ep.title}
                </option>
              ))}
            </select>
          </label>
        </div>

        {roleEvent ? <div className="grid grid-cols-2 gap-2">
          {kind === "character_relation" && <label>发起角色<select className="input-field" value={fromHolder} onChange={e => setFromHolder(e.target.value)}><option value="">请选择</option>{choices}</select></label>}
          <label>{kind === "character_relation" ? "对方角色" : "情绪主体"}<select className="input-field" value={holder} onChange={e => setHolder(e.target.value)}><option value="">请选择</option>{choices}</select></label>
          <label>状态维度<input className="input-field" value={subject} placeholder="例如信任度" onChange={e => setSubject(e.target.value)} /></label>
          <label>当前状态<input className="input-field" value={object} placeholder="例如保持防备" onChange={e => setObject(e.target.value)} /></label>
        </div> : <>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          <label className="block space-y-1">
            <span className="text-[11px] text-[var(--text-secondary)]">道具 / 对象 (object)</span>
            <input
              type="text"
              aria-label="道具对象"
              placeholder="例如：密信 / 资产 ID"
              value={object}
              onChange={(e) => setObject(e.target.value)}
              className="w-full rounded border border-[var(--border-subtle)] bg-[var(--bg-base)] px-2 py-1 text-[12px]"
            />
          </label>
          <label className="block space-y-1">
            <span className="text-[11px] text-[var(--text-secondary)]">事实主题 (subject)</span>
            <input
              type="text"
              aria-label="事实主题"
              placeholder="例如：密信藏在书房"
              value={subject}
              onChange={(e) => setSubject(e.target.value)}
              className="w-full rounded border border-[var(--border-subtle)] bg-[var(--bg-base)] px-2 py-1 text-[12px]"
            />
          </label>
          <label className="block space-y-1">
            <span className="text-[11px] text-[var(--text-secondary)]">持有人 / 接收人 (holder)</span>
            <input
              type="text"
              aria-label="持有人"
              placeholder="角色名或资产 ID"
              value={holder}
              onChange={(e) => setHolder(e.target.value)}
              className="w-full rounded border border-[var(--border-subtle)] bg-[var(--bg-base)] px-2 py-1 text-[12px]"
            />
          </label>
          <label className="block space-y-1">
            <span className="text-[11px] text-[var(--text-secondary)]">交出人 / 说谎者 (fromHolder)</span>
            <input
              type="text"
              aria-label="交出人"
              placeholder="转手/归还交出人或说谎者"
              value={fromHolder}
              onChange={(e) => setFromHolder(e.target.value)}
              className="w-full rounded border border-[var(--border-subtle)] bg-[var(--bg-base)] px-2 py-1 text-[12px]"
            />
          </label>
        </div>

        <label className="block space-y-1">
          <span className="text-[11px] text-[var(--text-secondary)]">
            知情角色 / 谎言受众 (knowers，逗号分隔)
          </span>
          <input
            type="text"
            aria-label="知情角色"
            placeholder="例如：林晚, 沈默"
            value={knowersText}
            onChange={(e) => setKnowersText(e.target.value)}
            className="w-full rounded border border-[var(--border-subtle)] bg-[var(--bg-base)] px-2 py-1 text-[12px]"
          />
        </label>

        </>}
        <label className="block space-y-1">
          <span className="text-[11px] text-[var(--text-secondary)]">出处证据 (evidence，必填)</span>
          <input
            type="text"
            aria-label="出处证据"
            placeholder="引用原文台词、场景动作或出处说明"
            value={evidence}
            onChange={(e) => setEvidence(e.target.value)}
            className="w-full rounded border border-[var(--border-subtle)] bg-[var(--bg-base)] px-2 py-1 text-[12px]"
          />
        </label>

        <button
          type="button"
          data-testid="btn-append-story-fact"
          className="btn-primary text-[11px]"
          disabled={loading || !evidence.trim()}
          onClick={() => void handleSubmitEvent()}
        >
          <Plus className="w-3.5 h-3.5" />
          <span>{supersedesId ? "保存修订事件" : "录入故事事实"}</span>
        </button>
      </div>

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

export { StoryFactSelectionPanel as StoryFactSelection };
