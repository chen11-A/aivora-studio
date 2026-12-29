import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { storyVisualSource } from "../../../shared/story-fact-evidence";
import { resolveStoryEntityLabel } from "../../../shared/story-fact-prompt";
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

export const KIND_LABELS: Record<StoryFactKind, string> = {
  truth: "故事真相 · 不推定角色知情",
  possession: "道具持有 (possession)",
  handover: "道具转手 (handover)",
  return: "道具归还 (return)",
  character_emotion: "角色情绪", character_relation: "人物关系",
  knowledge: "角色知情 (knowledge)",
  lie: "谎言·不成立知情 (lie)",
  flashback: "闪回·不改持有 (flashback)",
};

export function useStoryFactSelectionPanel({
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
    return activeShotId ? workspace.shots.find(s => s.id === activeShotId) ?? null : workspace.shots[0] ?? null;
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
  const [narrativeOrder, setNarrativeOrder] = useState("");
  const [kind, setEventKind] = useState<StoryFactKind>("possession");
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
  const [sourceBasis, setSourceBasis] = useState("confirmed");
  const visualSource = workspace && storyVisualSource(workspace, sourceShotId);
  const evidenceKey = visualSource ? JSON.stringify(visualSource.proof) : "";
  const invalidBasis = sourceBasis !== "confirmed" && sourceBasis !== "inference" &&
    (!visualSource || sourceBasis !== evidenceKey);
  const [ackReasons, setAckReasons] = useState<Record<string, string>>({});

  const setKind = (next: StoryFactKind) => {
    if (kind === next) return;
    // The same form fields have different roles in memories, lies and knowledge.
    setEventKind(next);
    if (next === "truth") setObject("");
    setKnowersText("");
    setHolder("");
    setFromHolder("");
    setHand("unknown");
  };

  const loadVersion = useRef(0);
  useEffect(() => {
    setSourceEpisodeId(activeShot?.episodeId ?? workspace?.episodes[0]?.id ?? "");
    setSourceSceneId(activeShot?.sceneId ?? "");
    setSourceShotId(activeShot?.id ?? "");
    setSupersedesId(null);
    setAckReasons({});
    setEvidence("");
    setSourceBasis("confirmed");
  }, [workspace?.project.id, workspace?.episodes[0]?.id, activeShot?.episodeId, activeShot?.sceneId, activeShot?.id]);

  const parsedBeforeOrder = useMemo(() => {
    const trimmed = beforeOrderInput.trim();
    if (!trimmed) return null;
    const n = Number(trimmed);
    return Number.isInteger(n) && n >= 0 ? n : null;
  }, [beforeOrderInput]);

  const loadFacts = useCallback(async () => {
    const version = ++loadVersion.current;
    setSelectedIds([]);
    onChange?.(undefined);
    setProjection(null);
    setBinding(null);
    if (!workspace || !branch.trim() || (beforeOrderInput.trim() && parsedBeforeOrder === null)) {
      setError("请填写分支名称，并将故事时间点留空或填为非负整数。");
      setLoading(false);
      return;
    }
    setLoading(true);
    setError("");
    try {
      const client = getDesktopClient();
      const [branchList, proj, bound] = await Promise.all([
        client.listStoryFactBranches({ projectId: workspace.project.id }),
        client.listStoryFacts({
          projectId: workspace.project.id,
          branch: branch.trim(),
          beforeOrder: parsedBeforeOrder,
        }),
        activeShot ? client.getStoryFactBinding({ projectId: workspace.project.id, shotId: activeShot.id }) : null,
      ]);
      if (version !== loadVersion.current) return;
      setBranches(branchList.includes(branch.trim()) ? branchList : [branch.trim(), ...branchList]);
      setProjection(proj);
      setBinding(bound);
    } catch (err) {
      if (version !== loadVersion.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (version === loadVersion.current) setLoading(false);
    }
  }, [workspace, branch, beforeOrderInput, parsedBeforeOrder, activeShot, onChange]);

  useEffect(() => {
    void loadFacts();
    return () => { ++loadVersion.current; };
  }, [loadFacts]);

  const handleToggleSelect = (ev: StoryFactEvent) => {
    if (loading || ev.stale || !projection || projection.branch !== branch.trim() ||
        projection.beforeOrder !== parsedBeforeOrder || !projection.events.some(item => item.id === ev.id)) return;
    const nextIds = selectedIds.includes(ev.id)
      ? selectedIds.filter((id) => id !== ev.id)
      : [...selectedIds, ev.id];
    setSelectedIds(nextIds);
    if (!onChange) return;
    const chosen = nextIds
      .map((id) => projection.events.find((item) => item.id === id && !item.stale))
      .filter((item): item is StoryFactEvent => Boolean(item));
    onChange(
      chosen.length > 0
        ? {
            branch: branch.trim(),
            ...(activeShot ? { shotId: activeShot.id } : {}),
            ...(parsedBeforeOrder !== null ? { beforeOrder: parsedBeforeOrder } : {}),
            events: chosen.map(({ id, sourceDigest }) => ({ id, sourceDigest })),
          }
        : undefined,
    );
  };

  const handleSubmitEvent = async () => {
    if (!workspace) return;
    const version = loadVersion.current;
    if (invalidBasis) {
      setError("已采用的画面或裁点变化，请重新核对依据。");
      return;
    }
    const orderNum = Number(storyOrder);
    const appearance = narrativeOrder.trim() ? Number(narrativeOrder) : undefined;
    if (!storyOrder.trim() || !Number.isInteger(orderNum) || orderNum < 0 ||
        (appearance !== undefined && (!Number.isInteger(appearance) || appearance < 0))) {
      setError("发生顺序和可选的讲述顺序均须为非负整数。");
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
      await getDesktopClient().appendStoryFact({
        projectId: workspace.project.id,
        branch: branch.trim(),
        storyOrder: orderNum,
        ...(supersedesId ? { supersedesId } : {}),
        event: {
          kind,
          ...(sourceBasis === "inference" || sourceBasis === "confirmed"
            ? { basis: sourceBasis } as const
            : { basis: "adopted" as const, ...visualSource?.proof }),
          ...(appearance === undefined ? {} : { narrativeOrder: appearance }),
          subject: subject.trim(),
          object: object.trim(),
          holder: holder.trim(),
          fromHolder: kind === "character_emotion" ? "" : fromHolder.trim(),
          knowers: kind.startsWith("character_") ? [] : knowers,
          hand: kind.startsWith("character_") ? "unknown" : hand,
          sourceEpisodeId: sourceEpisodeId || workspace.episodes[0]?.id || "",
          sourceSceneId: sourceSceneId || null,
          sourceShotId: sourceShotId || null,
          evidence: evidence.trim(),
        },
      });
      if (version !== loadVersion.current) return;
      setStatusMessage(
        supersedesId
          ? `已修订分支「${branch.trim()}」序 #${orderNum} 的事件（旧版本已保留在历史记录中）。`
          : `已录入分支「${branch.trim()}」序 #${orderNum} 的故事事实事件。`,
      );
      setSupersedesId(null);
      setEvidence("");
      setStoryOrder(String(orderNum + 10));
      setNarrativeOrder("");
      await loadFacts();
    } catch (err) {
      if (version !== loadVersion.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (version === loadVersion.current) setLoading(false);
    }
  };

  const startRevision = (ev: StoryFactEvent) => {
    setSupersedesId(ev.id);
    const { sourceTakeId, sourceTakeSha256, sourceWindow, basis } = ev.event;
    setSourceBasis(basis === "adopted" ? JSON.stringify({ sourceTakeId, sourceTakeSha256, sourceWindow })
      : basis ?? "confirmed");
    setStoryOrder(String(ev.storyOrder));
    setNarrativeOrder(ev.event.narrativeOrder?.toString() ?? "");
    setEventKind(ev.event.kind);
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
    if (!workspace || !activeShot || !projection || projection.branch !== branch.trim() ||
        projection.beforeOrder !== parsedBeforeOrder) return;
    const version = loadVersion.current;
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
      if (version !== loadVersion.current) return;
      const saved = await client.saveStoryFactBinding({
        projectId: workspace.project.id,
        shotId: activeShot.id,
        branch: branch.trim(),
        beforeOrder: targetBeforeOrder,
        expectedDigest: preview.snapshotDigest,
      });
      if (version !== loadVersion.current) return;
      setBinding(saved);
      setStatusMessage(
        `已为镜头「${activeShot.title}」绑定分支「${saved.branch}」时间点 < ${saved.beforeOrder}。${saved.message}`,
      );
    } catch (err) {
      if (version !== loadVersion.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (version === loadVersion.current) setLoading(false);
    }
  };

  const handleAckException = async (conflictKey: string, clear = false) => {
    if (!workspace || !activeShot) return;
    const version = loadVersion.current;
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
      if (version !== loadVersion.current) return;
      setBinding(updated);
      setStatusMessage(clear ? "已取消作者例外确认。" : "已确认为作者例外，计划检查将不再提示此冲突。");
    } catch (err) {
      if (version !== loadVersion.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (version === loadVersion.current) setLoading(false);
    }
  };

  if (!workspace) {
    return null;
  }

  const labelEntity = (raw: string) => resolveStoryEntityLabel(raw, workspace.assets);
  const labelEpisode = (id: string) => workspace.episodes.find((e) => e.id === id)?.title ?? id;
  const labelScene = (id: string | null) =>
    id ? workspace.scenes.find((s) => s.id === id)?.title ?? id : "—";
  return {
    onChange, workspace, activeShot, branches, branch, setBranch, beforeOrderInput,
    setBeforeOrderInput, projection, binding, selectedIds, loading, statusMessage, error,
    supersedesId, setSupersedesId, storyOrder, setStoryOrder, kind, setKind, subject, setSubject, hand, setHand,
    narrativeOrder, setNarrativeOrder, sourceSceneId, setSourceSceneId, sourceShotId, setSourceShotId,
    object, setObject, holder, setHolder, fromHolder, setFromHolder, knowersText, setKnowersText,
    sourceEpisodeId, setSourceEpisodeId, evidence, setEvidence, ackReasons, setAckReasons,
    loadFacts, handleToggleSelect, handleSubmitEvent, startRevision, handleBindActiveShot,
    handleAckException, labelEntity, labelEpisode, labelScene,
    sourceBasis, setSourceBasis, visualSource, evidenceKey, invalidBasis,
  };
}
