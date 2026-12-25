import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  BookOpenCheck,
  CheckCircle2,
  GitBranch,
  History,
  Plus,
  RefreshCw,
} from "lucide-react";
import { resolveStoryEntityLabel, storyFactPromptRecord } from "../../../shared/story-fact-prompt";
import type { ProjectWorkspace } from "../../../shared/types/domain";
import type {
  StoryFactBinding,
  StoryFactEvent,
  StoryFactHand,
  StoryFactKind,
  StoryFactProjection,
  StoryFactSelection as StoryFactSelectionValue,
} from "../../../shared/types/story-facts";
import { getDesktopClient } from "../../lib/desktop-client";
import { useStudioStore } from "../../store/useStudioStore";

const KIND_LABELS: Record<StoryFactKind, string> = {
  possession: "道具持有 (possession)",
  handover: "道具转手 (handover)",
  return: "道具归还 (return)",
  knowledge: "角色知情 (knowledge)",
  lie: "谎言·不成立知情 (lie)",
  flashback: "闪回·不改持有 (flashback)",
};

export function StoryFactSelectionPanel({
  workspace: propWorkspace,
  activeShotId: propShotId,
  onChange,
}: {
  workspace?: ProjectWorkspace | null;
  activeShotId?: string | null;
  onChange?: (selection?: StoryFactSelectionValue) => void;
}) {
  const storeWorkspace = useStudioStore((s) => s.workspace);
  const storeShotId = useStudioStore((s) => s.activeShotId);
  const workspace = propWorkspace !== undefined ? propWorkspace : storeWorkspace;
  const activeShotId = propShotId !== undefined ? propShotId : storeShotId;

  const activeShot = useMemo(() => {
    if (!workspace) return null;
    return workspace.shots.find((s) => s.id === activeShotId) ?? workspace.shots[0] ?? null;
  }, [workspace, activeShotId]);

  const [branches, setBranches] = useState<string[]>(["主线"]);
  const [branch, setBranch] = useState("主线");
  const [beforeOrderInput, setBeforeOrderInput] = useState("");
  const [projection, setProjection] = useState<StoryFactProjection | null>(null);
  const [binding, setBinding] = useState<StoryFactBinding | null>(null);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [statusMessage, setStatusMessage] = useState("");
  const [error, setError] = useState("");

  // Form state for adding / revising an event
  const [supersedesId, setSupersedesId] = useState<string | null>(null);
  const [storyOrder, setStoryOrder] = useState("10");
  const [kind, setKind] = useState<StoryFactKind>("possession");
  const [subject, setSubject] = useState("");
  const [object, setObject] = useState("");
  const [holder, setHolder] = useState("");
  const [fromHolder, setFromHolder] = useState("");
  const [knowersText, setKnowersText] = useState("");
  const [hand, setHand] = useState<StoryFactHand>("unknown");
  const [sourceEpisodeId, setSourceEpisodeId] = useState("");
  const [sourceSceneId, setSourceSceneId] = useState("");
  const [sourceShotId, setSourceShotId] = useState("");
  const [evidence, setEvidence] = useState("");
  const [ackReasons, setAckReasons] = useState<Record<string, string>>({});

  useEffect(() => {
    if (!workspace) return;
    if (!sourceEpisodeId && workspace.episodes[0]) {
      setSourceEpisodeId(workspace.episodes[0].id);
    }
    if (!sourceSceneId && workspace.scenes[0]) {
      setSourceSceneId(workspace.scenes[0].id);
    }
    if (!sourceShotId && activeShot) {
      setSourceShotId(activeShot.id);
    }
  }, [workspace, activeShot, sourceEpisodeId, sourceSceneId, sourceShotId]);

  const parsedBeforeOrder = useMemo(() => {
    const trimmed = beforeOrderInput.trim();
    if (!trimmed) return null;
    const n = Number(trimmed);
    return Number.isInteger(n) && n >= 0 ? n : null;
  }, [beforeOrderInput]);

  const loadFacts = useCallback(async () => {
    if (!workspace || !branch.trim()) return;
    setLoading(true);
    setError("");
    try {
      const client = getDesktopClient();
      const [branchList, proj] = await Promise.all([
        client.listStoryFactBranches({ projectId: workspace.project.id }),
        client.listStoryFacts({
          projectId: workspace.project.id,
          branch: branch.trim(),
          beforeOrder: parsedBeforeOrder,
        }),
      ]);
      setBranches(branchList.includes(branch.trim()) ? branchList : [branch.trim(), ...branchList]);
      setProjection(proj);
      if (activeShot) {
        const curBinding = await client.getStoryFactBinding({
          projectId: workspace.project.id,
          shotId: activeShot.id,
        });
        setBinding(curBinding);
      } else {
        setBinding(null);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [workspace, branch, parsedBeforeOrder, activeShot]);

  useEffect(() => {
    setSelectedIds([]);
    onChange?.(undefined);
    void loadFacts();
  }, [loadFacts, onChange]);

  const handleToggleSelect = (ev: StoryFactEvent) => {
    const nextIds = selectedIds.includes(ev.id)
      ? selectedIds.filter((id) => id !== ev.id)
      : [...selectedIds, ev.id];
    setSelectedIds(nextIds);
    if (!projection || !onChange) return;
    const chosen = nextIds
      .map((id) => projection.allActiveEvents.find((item) => item.id === id))
      .filter((item): item is StoryFactEvent => Boolean(item));
    onChange(
      chosen.length > 0
        ? {
            branch: branch.trim(),
            events: chosen.map(({ id, sourceDigest }) => ({ id, sourceDigest })),
          }
        : undefined,
    );
  };

  const handleSubmitEvent = async () => {
    if (!workspace) return;
    const orderNum = Number(storyOrder);
    if (!Number.isInteger(orderNum) || orderNum < 0) {
      setError("故事顺序必须为非负整数。");
      return;
    }
    setLoading(true);
    setError("");
    setStatusMessage("");
    try {
      const knowers = knowersText
        .split(/[,，、\s]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const updated = await getDesktopClient().appendStoryFact({
        projectId: workspace.project.id,
        branch: branch.trim(),
        storyOrder: orderNum,
        ...(supersedesId ? { supersedesId } : {}),
        event: {
          kind,
          subject: subject.trim(),
          object: object.trim(),
          holder: holder.trim(),
          fromHolder: fromHolder.trim(),
          knowers,
          hand,
          sourceEpisodeId: sourceEpisodeId || workspace.episodes[0]?.id || "",
          sourceSceneId: sourceSceneId || null,
          sourceShotId: sourceShotId || null,
          evidence: evidence.trim(),
        },
      });
      setProjection(updated);
      setStatusMessage(
        supersedesId
          ? `已修订分支「${branch.trim()}」序 #${orderNum} 的事件（旧版本已保留在历史记录中）。`
          : `已录入分支「${branch.trim()}」序 #${orderNum} 的故事事实事件。`,
      );
      setSupersedesId(null);
      setEvidence("");
      setStoryOrder(String(orderNum + 10));
      await loadFacts();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const startRevision = (ev: StoryFactEvent) => {
    setSupersedesId(ev.id);
    setStoryOrder(String(ev.storyOrder));
    setKind(ev.event.kind);
    setSubject(ev.event.subject);
    setObject(ev.event.object);
    setHolder(ev.event.holder);
    setFromHolder(ev.event.fromHolder);
    setKnowersText(ev.event.knowers.join(", "));
    setHand(ev.event.hand);
    setSourceEpisodeId(ev.event.sourceEpisodeId);
    setSourceSceneId(ev.event.sourceSceneId ?? "");
    setSourceShotId(ev.event.sourceShotId ?? "");
    setEvidence(ev.event.evidence);
    setStatusMessage(`正在修订事件 ${ev.id}（保持分支「${ev.branch}」与序 #${ev.storyOrder}）`);
  };

  const handleBindActiveShot = async () => {
    if (!workspace || !activeShot) return;
    const targetBeforeOrder =
      parsedBeforeOrder ??
      (projection?.allActiveEvents.length
        ? Math.max(...projection.allActiveEvents.map((e) => e.storyOrder)) + 1
        : 100);
    setLoading(true);
    setError("");
    setStatusMessage("");
    try {
      const client = getDesktopClient();
      const preview = await client.previewStoryFactBinding({
        projectId: workspace.project.id,
        shotId: activeShot.id,
        branch: branch.trim(),
        beforeOrder: targetBeforeOrder,
      });
      const saved = await client.saveStoryFactBinding({
        projectId: workspace.project.id,
        shotId: activeShot.id,
        branch: branch.trim(),
        beforeOrder: targetBeforeOrder,
        expectedDigest: preview.snapshotDigest,
      });
      setBinding(saved);
      setStatusMessage(
        `已为镜头「${activeShot.title}」绑定分支「${saved.branch}」时间点 < ${saved.beforeOrder}。${saved.message}`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const handleAckException = async (conflictKey: string, clear = false) => {
    if (!workspace || !activeShot) return;
    const reason = (ackReasons[conflictKey] ?? "剧情刻意安排").trim();
    setLoading(true);
    setError("");
    try {
      const updated = await getDesktopClient().acknowledgeStoryFactException({
        projectId: workspace.project.id,
        shotId: activeShot.id,
        conflictKey,
        reason,
        clear,
      });
      setBinding(updated);
      setStatusMessage(clear ? "已取消作者例外确认。" : "已确认为作者例外，计划检查将不再提示此冲突。");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  if (!workspace) {
    return <p className="text-[12px] text-[var(--text-muted)]">请先打开作品以管理跨集故事事实。</p>;
  }

  const labelEntity = (raw: string) => resolveStoryEntityLabel(raw, workspace.assets);
  const labelEpisode = (id: string) => workspace.episodes.find((e) => e.id === id)?.title ?? id;
  const labelScene = (id: string | null) =>
    id ? workspace.scenes.find((s) => s.id === id)?.title ?? id : "—";

  return (
    <div className="space-y-4 text-[12px]" data-testid="story-fact-selection">
      <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3 space-y-2">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 font-semibold text-[var(--text-primary)]">
            <GitBranch className="w-3.5 h-3.5 text-[var(--accent-primary-text)]" />
            <span>跨集故事事实与分支时间点投影</span>
          </div>
          <button
            type="button"
            className="btn-secondary text-[11px]"
            disabled={loading}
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

          {projection.flashbacks.length > 0 && (
            <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-2.5 text-[11px]">
              <div className="font-medium text-[var(--text-primary)] mb-1">
                闪回事件（{projection.flashbacks.length} · 不改变当前持有）
              </div>
              <ul className="space-y-1">
                {projection.flashbacks.map((fb) => (
                  <li key={fb.provenance.eventId} className="text-[var(--text-muted)]">
                    序#{fb.provenance.storyOrder} · {fb.subject || labelEntity(fb.object)} · 出处：「
                    {fb.provenance.evidence}」
                  </li>
                ))}
              </ul>
            </div>
          )}

          {/* Active Events + Revision + Opt-in Context Selection */}
          <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-2.5 space-y-1.5">
            <div className="font-medium text-[var(--text-primary)]">
              活跃事件台账（{projection.allActiveEvents.length}）
            </div>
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
            <p className="text-[11px] text-[var(--text-muted)]">
              当前镜头尚未绑定故事事实时间点；绑定后计划生成将自动给出非阻断提示。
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
