import { useCallback, useEffect, useMemo, useState } from "react";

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
          fromHolder: kind === "character_emotion" ? "" : fromHolder.trim(),
          knowers: kind.startsWith("character_") ? [] : knowers,
          hand: kind.startsWith("character_") ? "unknown" : hand,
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
    return null;
  }

  const labelEntity = (raw: string) => resolveStoryEntityLabel(raw, workspace.assets);
  const labelEpisode = (id: string) => workspace.episodes.find((e) => e.id === id)?.title ?? id;
  const labelScene = (id: string | null) =>
    id ? workspace.scenes.find((s) => s.id === id)?.title ?? id : "—";
  return {
    onChange, workspace, activeShot, branches, branch, setBranch, beforeOrderInput,
    setBeforeOrderInput, projection, binding, selectedIds, loading, statusMessage, error,
    supersedesId, setSupersedesId, storyOrder, setStoryOrder, kind, setKind, subject, setSubject,
    object, setObject, holder, setHolder, fromHolder, setFromHolder, knowersText, setKnowersText,
    sourceEpisodeId, setSourceEpisodeId, evidence, setEvidence, ackReasons, setAckReasons,
    loadFacts, handleToggleSelect, handleSubmitEvent, startRevision, handleBindActiveShot,
    handleAckException, labelEntity, labelEpisode, labelScene,
  };
}
