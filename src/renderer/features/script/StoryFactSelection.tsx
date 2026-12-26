import { factBasisName } from "../../../shared/story-fact-evidence";
import { StoryBasisPicker, StoryEvidenceTrail, StoryTruths } from "./StoryFactEvidence";
import { StoryFlashbacks } from "./StoryFlashbacks";
import { AlertTriangle, BookOpenCheck, CheckCircle2, GitBranch, History, Plus, RefreshCw } from "lucide-react";
import { storyFactPromptRecord } from "../../../shared/story-fact-prompt";
import type { StoryFactHand, StoryFactKind } from "../../../shared/types/story-facts";
import { useStoryFactSelectionPanel, KIND_LABELS } from "./useStoryFactSelectionPanel";

export function StoryFactSelectionPanel(props: Parameters<typeof useStoryFactSelectionPanel>[0]) {
  const model = useStoryFactSelectionPanel(props);
  if (!model) return <p className="text-[12px] text-[var(--text-muted)]">请先打开作品以管理跨集故事事实。</p>;
  const {
    onChange, workspace, activeShot, branches, branch, setBranch, beforeOrderInput,
    setBeforeOrderInput, projection, binding, selectedIds, loading, statusMessage, error,
    supersedesId, setSupersedesId, storyOrder, setStoryOrder, kind, setKind, subject, setSubject,
    narrativeOrder, setNarrativeOrder, sourceSceneId, setSourceSceneId, sourceShotId, setSourceShotId,
    object, setObject, holder, setHolder, fromHolder, setFromHolder, knowersText, setKnowersText,
    sourceEpisodeId, setSourceEpisodeId, evidence, setEvidence, ackReasons, setAckReasons,
    loadFacts, handleToggleSelect, handleSubmitEvent, startRevision, handleBindActiveShot,
    handleAckException, labelEntity,
  } = model;
  const roleEvent = kind === "character_emotion" || kind === "character_relation";
  const characters = workspace.assets.filter(a => a.kind === "character");
  const choices = characters.map(a => <option key={a.id} value={a.id}>{labelEntity(a.id)}</option>);
  const duplicates = characters.filter(a => characters.some(b => b.id !== a.id && b.name === a.name));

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
          按故事发生顺序推导状态。讲述顺序只记录观众何时看到。回忆不改变当前持有人，也不代表角色现在知情。谎言不算知情依据。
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
              只看发生顺序早于此数的事实（留空看全部）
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
          <StoryTruths workspace={workspace} projection={projection} />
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
                      <StoryEvidenceTrail workspace={workspace} projection={projection}
                        trail={prop.trail.length ? prop.trail : [prop.provenance]} />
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
                      <StoryEvidenceTrail workspace={workspace} projection={projection}
                        trail={item.trail.length ? item.trail : [item.provenance]} />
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
                            loading || ev.stale || !projection.events.some(item => item.id === ev.id) ||
                            (selectedIds.length >= 20 && !selectedIds.includes(ev.id))
                          }
                          onChange={() => handleToggleSelect(ev)}
                          className="mt-0.5"
                        />
                      )}
                      <div className="min-w-0">
                        <div className="font-medium text-[var(--text-primary)]">
                          发生 #{ev.storyOrder} · 讲述 {ev.event.narrativeOrder ?? "未标注"} · {KIND_LABELS[ev.event.kind]}
                          {" · "}{factBasisName(ev.event.basis)} {ev.event.sourceTakeId}
                          {projection.beforeOrder !== null && ev.storyOrder >= projection.beforeOrder && " · 时间点外，未计入"}
                          {ev.stale && (
                            <span className="ml-1.5 text-[10px] text-[var(--accent-amber-text)]">
                              来源或采用版本已变化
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
              disabled={loading || !projection}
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
          <label>故事发生顺序<input className="input-field" type="number" min={0} aria-label="故事顺序"
            disabled={Boolean(supersedesId)} value={storyOrder} onChange={e => setStoryOrder(e.target.value)} /></label>
          <label>讲述顺序（可选）<input className="input-field" type="number" min={0} aria-label="讲述顺序"
            value={narrativeOrder} onChange={e => setNarrativeOrder(e.target.value)} placeholder="观众看到的先后" /></label>
          <label>来源分集<select className="input-field" aria-label="来源分集" value={sourceEpisodeId}
            onChange={e => { setSourceEpisodeId(e.target.value); setSourceSceneId(""); setSourceShotId(""); }}>
            {workspace.episodes.map(ep => <option key={ep.id} value={ep.id}>{ep.title}</option>)}
          </select></label>
          <label>来源场次<select className="input-field" value={sourceSceneId}
            onChange={e => { setSourceSceneId(e.target.value); setSourceShotId(""); }}>
            <option value="">仅标分集</option>
            {workspace.scenes.filter(s => s.episodeId === sourceEpisodeId).map(s => <option key={s.id} value={s.id}>{s.title}</option>)}
          </select></label>
          <label>来源镜头<select className="input-field" value={sourceShotId} disabled={!sourceSceneId}
            onChange={e => setSourceShotId(e.target.value)}>
            <option value="">未指定</option>
            {workspace.shots.filter(s => s.sceneId === sourceSceneId && s.episodeId === sourceEpisodeId)
              .map(s => <option key={s.id} value={s.id}>{s.title}</option>)}
          </select></label>
        </div>

        <StoryBasisPicker model={model} />
        {["possession", "handover", "return", "flashback"].includes(kind) && (
          <label>接收后手别<select aria-label="接收后手别" className="input-field" value={model.hand}
            onChange={e => model.setHand(e.target.value as StoryFactHand)}>
            <option value="unknown">未知</option><option value="left">左手</option>
            <option value="right">右手</option><option value="both">双手</option>
          </select></label>
        )}
        {kind === "truth" ? <label className="block">事实主题
          <input className="input-field" aria-label="事实主题" value={subject}
            onChange={e => setSubject(e.target.value)} placeholder="例如信是父亲写的" />
        </label> : roleEvent ? <div className="grid grid-cols-2 gap-2">
          {kind === "character_relation" && <label>发起角色<select className="input-field" value={fromHolder} onChange={e => setFromHolder(e.target.value)}><option value="">请选择</option>{choices}</select></label>}
          <label>{kind === "character_relation" ? "对方角色" : "情绪主体"}<select className="input-field" value={holder} onChange={e => setHolder(e.target.value)}><option value="">请选择</option>{choices}</select></label>
          <label>状态维度<input className="input-field" value={subject} placeholder="例如信任度" onChange={e => setSubject(e.target.value)} /></label>
          <label>当前状态<input className="input-field" value={object} placeholder="例如保持防备" onChange={e => setObject(e.target.value)} /></label>
        </div> : <>
        {duplicates.length > 0 && <p>同名角色请填写括号内的 ID。{duplicates.map(a => labelEntity(a.id)).join("、")}</p>}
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

        {["knowledge", "lie", "flashback"].includes(kind) && <label className="block space-y-1">
          <span className="text-[11px] text-[var(--text-secondary)]">
            {kind === "flashback" ? "回忆中的知情角色（不计入现状）" : kind === "lie" ? "谎言受众" : "知情角色"}，逗号分隔
          </span>
          <input
            type="text"
            aria-label="知情角色"
            placeholder="例如：林晚, 沈默"
            value={knowersText}
            onChange={(e) => setKnowersText(e.target.value)}
            className="w-full rounded border border-[var(--border-subtle)] bg-[var(--bg-base)] px-2 py-1 text-[12px]"
          />
        </label>}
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
          disabled={loading || !evidence.trim() || model.invalidBasis}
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
