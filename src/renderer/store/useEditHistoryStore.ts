import { assertVideoAdoption } from "../lib/candidate-review";
import { saveSelections } from "./video-selection-journal";
import { create } from "zustand";
import type { EpisodeBgmCue, EpisodeSubtitleCue, Shot, UpdateShotInput } from "@shared/types/domain";
import type { ShotSplitRestoreSnapshot } from "@shared/types/v24-ipc";
import { takeSelectionSnapshot, type TakeSelectionSnapshot } from "@shared/take-selection-history";
import { getDesktopClient } from "../lib/desktop-client";
import { flushPendingSaves, useStudioStore, studioSessionToken, isCurrentStudioSession } from "./useStudioStore";

export type EditHistoryCommand =
  | { kind: "shot_patch"; projectId: string; episodeId?: string | null; shotId: string; label: string; timestampMs: number; before: Omit<UpdateShotInput, "projectId">; after: Omit<UpdateShotInput, "projectId"> }
  | { kind: "bgm_cues"; projectId: string; episodeId: string; label: string; timestampMs: number; before: EpisodeBgmCue[]; after: EpisodeBgmCue[] }
  | { kind: "episode_subtitle_cues"; projectId: string; episodeId: string; label: string; timestampMs: number; before: EpisodeSubtitleCue[]; after: EpisodeSubtitleCue[]; beforeCutDigest?: string | null; afterCutDigest?: string | null }
  | { kind: "shot_reorder"; projectId: string; episodeId: string; label: string; timestampMs: number; beforeOrder: string[]; afterOrder: string[] }
  | { kind: "shot_split"; projectId: string; episodeId: string; firstShotId: string; secondShotId: string; splitOffsetSec: number; snapshot: ShotSplitRestoreSnapshot; label: string; timestampMs: number }
  | { kind: "shot_duplicate"; projectId: string; episodeId: string; sourceShotId: string; duplicatedShotId: string; label: string; timestampMs: number }
  | { kind: "take_select"; projectId: string; episodeId?: string | null; shotId: string; takeKind: "image" | "video" | "speech"; beforeTakeId: string | null; afterTakeId: string; beforeState?: TakeSelectionSnapshot; afterState?: TakeSelectionSnapshot; label: string; timestampMs: number }
  | { kind: "shot_move"; projectId: string; episodeId?: string | null; shotId: string; direction: "up" | "down"; label: string; timestampMs: number };

const MAX_HISTORY = 50;
const COALESCE_MS = 750;

function matchesEpisodeScope(cmd: EditHistoryCommand, projectId: string, activeEpisodeId: string | null): boolean {
  if (cmd.projectId !== projectId) return false;
  const cmdEp = cmd.episodeId ?? null;
  if (activeEpisodeId == null || cmdEp == null) return true;
  return cmdEp === activeEpisodeId;
}

function findLatestScopedIndex(stack: ReadonlyArray<EditHistoryCommand>, projectId: string, activeEpisodeId: string | null): number {
  for (let i = stack.length - 1; i >= 0; i -= 1) {
    if (matchesEpisodeScope(stack[i]!, projectId, activeEpisodeId)) return i;
  }
  return -1;
}

function clearScopedRedo(redoStack: ReadonlyArray<EditHistoryCommand>, projectId: string, episodeId: string | null): EditHistoryCommand[] {
  return redoStack.filter((cmd) => !matchesEpisodeScope(cmd, projectId, episodeId));
}

export function selectEpisodeHistorySummary(
  state: { undoStack: ReadonlyArray<EditHistoryCommand>; redoStack: ReadonlyArray<EditHistoryCommand> },
  projectId: string | null,
  activeEpisodeId: string | null,
): { undoCount: number; redoCount: number; nextUndoLabel: string | null; nextRedoLabel: string | null } {
  if (!projectId) return { undoCount: 0, redoCount: 0, nextUndoLabel: null, nextRedoLabel: null };
  let undoCount = 0;
  let nextUndoLabel: string | null = null;
  for (let i = state.undoStack.length - 1; i >= 0; i -= 1) {
    const c = state.undoStack[i]!;
    if (matchesEpisodeScope(c, projectId, activeEpisodeId)) {
      undoCount += 1;
      if (nextUndoLabel === null) nextUndoLabel = c.label;
    }
  }
  let redoCount = 0;
  let nextRedoLabel: string | null = null;
  for (let i = state.redoStack.length - 1; i >= 0; i -= 1) {
    const c = state.redoStack[i]!;
    if (matchesEpisodeScope(c, projectId, activeEpisodeId)) {
      redoCount += 1;
      if (nextRedoLabel === null) nextRedoLabel = c.label;
    }
  }
  return { undoCount, redoCount, nextUndoLabel, nextRedoLabel };
}

function extractShotBeforePatch(shot: Shot, patch: Omit<UpdateShotInput, "projectId">): Omit<UpdateShotInput, "projectId"> {
  const before: Record<string, unknown> = { shotId: shot.id };
  for (const key of Object.keys(patch)) {
    if (key === "frameCadence") before[key] = shot.frameCadence ?? "native";
    else if (key === "visibleTextConstraint") before[key] = shot.visibleTextConstraint ?? "";
    else if (key !== "shotId") before[key] = key === "locked" ? Boolean(shot.locked) : (shot as Record<string, unknown>)[key];
  }
  return before as Omit<UpdateShotInput, "projectId">;
}

function replayPatch(projectId: string, target: Omit<UpdateShotInput, "projectId">, basis: Omit<UpdateShotInput, "projectId">) {
  const expectedFields: Record<string, unknown> = Object.fromEntries(Object.entries(basis).filter(([key]) => key !== "shotId"));
  if (expectedFields.frameCadence === "native") expectedFields.frameCadence = undefined;
  if (basis.visibleTextConstraint !== undefined) expectedFields.visibleTextConstraint = basis.visibleTextConstraint.trim() || undefined;
  const input = { projectId, ...target, expectedFields };
  return getDesktopClient().updateShot(input);
}
function samePatchKeys(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  return Object.keys(a).sort().join(",") === Object.keys(b).sort().join(",");
}

function applyHistoryWorkspace(session: number, projectId: string, incoming: NonNullable<ReturnType<typeof useStudioStore.getState>["workspace"]>): void {
  if (!isCurrentStudioSession(session, projectId) || incoming.project.id !== projectId)
    throw new Error("作品已切换，结果未覆盖当前工作区");
  useStudioStore.getState().applyIncomingWorkspace(incoming);
}

interface EditHistoryStore {
  undoStack: EditHistoryCommand[];
  redoStack: EditHistoryCommand[];
  replaying: boolean;
  recordShotPatch: (input: { projectId: string; prevShot: Shot; patch: Omit<UpdateShotInput, "projectId">; label?: string }) => void;
  recordBgmCues: (input: { projectId: string; episodeId: string; before: EpisodeBgmCue[]; after: EpisodeBgmCue[]; label?: string }) => void;
  recordEpisodeSubtitleCues: (input: { projectId: string; episodeId: string; before: EpisodeSubtitleCue[]; after: EpisodeSubtitleCue[]; beforeCutDigest?: string | null; afterCutDigest?: string | null; label?: string }) => void;
  recordShotReorder: (input: { projectId: string; episodeId: string; beforeOrder: string[]; afterOrder: string[]; label?: string }) => void;
  recordShotSplit: (input: { projectId: string; episodeId: string; firstShotId: string; secondShotId: string; splitOffsetSec: number; snapshot: ShotSplitRestoreSnapshot; label?: string }) => void;
  recordShotDuplicate: (input: { projectId: string; episodeId: string; sourceShotId: string; duplicatedShotId: string; label?: string }) => void;
  recordTakeSelect: (input: { projectId: string; shotId: string; takeKind: "image" | "video" | "speech"; beforeTakeId: string | null; afterTakeId: string; beforeShot?: Shot; afterShot?: Shot; label?: string }) => void;
  recordShotMove: (input: { projectId: string; shotId: string; direction: "up" | "down"; label?: string }) => void;
  undo: (episodeIdOverride?: string | null) => Promise<boolean>;
  redo: (episodeIdOverride?: string | null) => Promise<boolean>;
  clear: () => void;
}

function inferShotPatchLabel(patch: Omit<UpdateShotInput, "projectId">): string {
  if ("locked" in patch) return patch.locked ? "锁定镜头" : "解锁镜头";
  if ("trimInSec" in patch || "trimOutSec" in patch) return "裁切入出点";
  if ("playbackRate" in patch) return "调整镜头变速";
  if ("freezeTailSec" in patch) return "调整末帧定格";
  if ("frameCadence" in patch) return "修改定格帧率";
  if ("impactFx" in patch) return "修改冲击特效";
  if ("colorGradePreset" in patch) return "修改单镜调色";
  if ("reframe" in patch) return "调整焦距构图";
  if ("seamTransitionType" in patch || "seamTransitionSec" in patch) return "修改转场";
  if ("audioJcutSec" in patch) return "调整音画错峰";
  if ("seamSfxType" in patch || "seamSfxVolumeDb" in patch) return "修改接缝音效";
  if ("actionSfxCues" in patch) return "修改镜内动作音效";
  if ("overlayCard" in patch) return "修改 2D 漫剧包装";
  if ("subtitle" in patch) return "修改字幕";
  if ("dialogue" in patch) return "修改对白";
  if ("durationSec" in patch) return "修改镜头时长";
  return "编辑镜头";
}

export const useEditHistoryStore = create<EditHistoryStore>((set, get) => ({
  undoStack: [],
  redoStack: [],
  replaying: false,

  recordShotPatch({ projectId, prevShot, patch, label }) {
    const before = extractShotBeforePatch(prevShot, patch);
    const now = Date.now();
    const stack = get().undoStack;
    const top = stack[stack.length - 1];
    if (
      !get().replaying && top &&
      top.kind === "shot_patch" &&
      top.projectId === projectId &&
      top.shotId === patch.shotId &&
      now - top.timestampMs <= COALESCE_MS &&
      samePatchKeys(top.after as Record<string, unknown>, patch as Record<string, unknown>)
    ) {
      const merged: EditHistoryCommand = { ...top, after: { ...patch }, timestampMs: now };
      set({ undoStack: [...stack.slice(0, -1), merged], redoStack: clearScopedRedo(get().redoStack, projectId, prevShot.episodeId) });
      return;
    }
    const cmd: EditHistoryCommand = {
      kind: "shot_patch",
      projectId,
      episodeId: prevShot.episodeId,
      shotId: patch.shotId,
      label: label ?? inferShotPatchLabel(patch),
      timestampMs: now,
      before,
      after: { ...patch },
    };
    set({ undoStack: [...stack.slice(-(MAX_HISTORY - 1)), cmd], redoStack: clearScopedRedo(get().redoStack, projectId, prevShot.episodeId) });
  },

  recordBgmCues({ projectId, episodeId, before, after, label }) {
    const cmd: EditHistoryCommand = {
      kind: "bgm_cues",
      projectId,
      episodeId,
      label: label ?? "修改分段配乐",
      timestampMs: Date.now(),
      before: structuredClone(before),
      after: structuredClone(after),
    };
    set((s) => ({
      undoStack: [...s.undoStack.slice(-(MAX_HISTORY - 1)), cmd],
      redoStack: clearScopedRedo(s.redoStack, projectId, episodeId),
    }));
  },

  recordEpisodeSubtitleCues({ projectId, episodeId, before, after, beforeCutDigest, afterCutDigest, label }) {
    const now = Date.now();
    const stack = get().undoStack;
    const top = stack[stack.length - 1];
    const resolvedLabel = label ?? "调整整集 SRT 字幕";
    if (
      !get().replaying && top &&
      top.kind === "episode_subtitle_cues" &&
      top.projectId === projectId &&
      top.episodeId === episodeId &&
      top.label === resolvedLabel &&
      now - top.timestampMs <= COALESCE_MS
    ) {
      const merged: EditHistoryCommand = { ...top, after: structuredClone(after), afterCutDigest: afterCutDigest === undefined ? top.afterCutDigest : afterCutDigest, timestampMs: now };
      set({ undoStack: [...stack.slice(0, -1), merged], redoStack: clearScopedRedo(get().redoStack, projectId, episodeId) });
      return;
    }
    const cmd: EditHistoryCommand = {
      kind: "episode_subtitle_cues",
      projectId,
      episodeId,
      label: resolvedLabel,
      timestampMs: now,
      before: structuredClone(before),
      after: structuredClone(after),
      beforeCutDigest, afterCutDigest,
    };
    set({ undoStack: [...stack.slice(-(MAX_HISTORY - 1)), cmd], redoStack: clearScopedRedo(get().redoStack, projectId, episodeId) });
  },

  recordShotReorder({ projectId, episodeId, beforeOrder, afterOrder, label }) {
    const cmd: EditHistoryCommand = {
      kind: "shot_reorder",
      projectId,
      episodeId,
      label: label ?? "调整镜头顺序",
      timestampMs: Date.now(),
      beforeOrder: [...beforeOrder],
      afterOrder: [...afterOrder],
    };
    set((s) => ({
      undoStack: [...s.undoStack.slice(-(MAX_HISTORY - 1)), cmd],
      redoStack: clearScopedRedo(s.redoStack, projectId, episodeId),
    }));
  },

  recordShotSplit({ projectId, episodeId, firstShotId, secondShotId, splitOffsetSec, snapshot, label }) {
    const cmd: EditHistoryCommand = {
      kind: "shot_split",
      projectId,
      episodeId,
      firstShotId,
      secondShotId,
      splitOffsetSec,
      snapshot: structuredClone(snapshot),
      label: label ?? "无损拆镜",
      timestampMs: Date.now(),
    };
    set((s) => ({
      undoStack: [...s.undoStack.slice(-(MAX_HISTORY - 1)), cmd],
      redoStack: clearScopedRedo(s.redoStack, projectId, episodeId),
    }));
  },

  recordShotDuplicate({ projectId, episodeId, sourceShotId, duplicatedShotId, label }) {
    const cmd: EditHistoryCommand = {
      kind: "shot_duplicate",
      projectId,
      episodeId,
      sourceShotId,
      duplicatedShotId,
      label: label ?? "复制镜头",
      timestampMs: Date.now(),
    };
    set((s) => ({
      undoStack: [...s.undoStack.slice(-(MAX_HISTORY - 1)), cmd],
      redoStack: clearScopedRedo(s.redoStack, projectId, episodeId),
    }));
  },

  recordTakeSelect({ projectId, shotId, takeKind, beforeTakeId, afterTakeId, beforeShot, afterShot, label }) {
    if (beforeTakeId === afterTakeId || !beforeTakeId) return;
    const episodeId = beforeShot?.episodeId ?? afterShot?.episodeId ?? useStudioStore.getState().workspace?.shots.find((s) => s.id === shotId)?.episodeId ?? null;
    const cmd: EditHistoryCommand = {
      kind: "take_select",
      projectId,
      episodeId,
      shotId,
      takeKind,
      beforeTakeId,
      afterTakeId,
      ...(takeKind === "video" && beforeShot && afterShot ? { beforeState: takeSelectionSnapshot(beforeShot), afterState: takeSelectionSnapshot(afterShot) } : {}),
      label: label ?? "切换采用版本",
      timestampMs: Date.now(),
    };
    set((s) => ({ undoStack: [...s.undoStack.slice(-(MAX_HISTORY - 1)), cmd], redoStack: clearScopedRedo(s.redoStack, projectId, episodeId) }));
  },

  recordShotMove({ projectId, shotId, direction, label }) {
    const episodeId = useStudioStore.getState().workspace?.shots.find((s) => s.id === shotId)?.episodeId ?? null;
    const cmd: EditHistoryCommand = {
      kind: "shot_move",
      projectId,
      episodeId,
      shotId,
      direction,
      label: label ?? (direction === "up" ? "上移镜头" : "下移镜头"),
      timestampMs: Date.now(),
    };
    set((s) => ({ undoStack: [...s.undoStack.slice(-(MAX_HISTORY - 1)), cmd], redoStack: clearScopedRedo(s.redoStack, projectId, episodeId) }));
  },

  async undo(episodeIdOverride) {
    const studio = useStudioStore.getState();
    const ws = studio.workspace;
    if (get().replaying || !ws) return false;
    const targetEp = episodeIdOverride !== undefined
      ? episodeIdOverride
      : (studio.activeEpisodeId && ws.episodes.some((e) => e.id === studio.activeEpisodeId) ? studio.activeEpisodeId : null);
    const stack = get().undoStack;
    const idx = findLatestScopedIndex(stack, ws.project.id, targetEp);
    const cmd = idx >= 0 ? stack[idx] : undefined;
    if (!cmd) return false;

    const session = studioSessionToken();
    set({ replaying: true });
    try {
      if (!(await flushPendingSaves())) throw new Error("存在未保存的修改，请先重试保存");
      if (!isCurrentStudioSession(session, cmd.projectId)) return false;
      if (cmd.kind === "shot_patch") {
        if (cmd.before.selectedVideoTakeId) assertVideoAdoption(useStudioStore.getState().workspace, cmd.projectId, cmd.shotId, cmd.before.selectedVideoTakeId);
        const saved = await replayPatch(cmd.projectId, cmd.before, cmd.after);
        const current = useStudioStore.getState().workspace;
        if (!current || !isCurrentStudioSession(session, cmd.projectId)) throw new Error("作品已切换");
        useStudioStore.getState().applyIncomingWorkspace({ ...current, shots: current.shots.map((shot) => shot.id === saved.id ? saved : shot) });
      } else if (cmd.kind === "take_select" && cmd.beforeTakeId) {
        if (cmd.takeKind === "video") assertVideoAdoption(useStudioStore.getState().workspace, cmd.projectId, cmd.shotId, cmd.beforeTakeId);
        const nextWs = await getDesktopClient().selectTake({
          projectId: cmd.projectId, shotId: cmd.shotId, takeId: cmd.beforeTakeId, kind: cmd.takeKind,
          ...(cmd.beforeState && cmd.afterState ? { selectionRestore: { expected: cmd.afterState, target: cmd.beforeState } } : {}),
        });
        applyHistoryWorkspace(session, cmd.projectId, nextWs);
      } else if (cmd.kind === "shot_move") {
        const nextWs = await getDesktopClient().moveShot({
          projectId: cmd.projectId, shotId: cmd.shotId, direction: cmd.direction === "up" ? "down" : "up",
        });
        applyHistoryWorkspace(session, cmd.projectId, nextWs);
        useStudioStore.setState({ activeShotId: cmd.shotId });
      } else if (cmd.kind === "shot_reorder") {
        const res = await getDesktopClient().reorderEpisodeShots({
          projectId: cmd.projectId,
          episodeId: cmd.episodeId,
          orderedShotIds: cmd.beforeOrder,
        });
        if (!res.ok || !res.workspace) throw new Error(res.message || "操作被拒绝");
        applyHistoryWorkspace(session, cmd.projectId, res.workspace);
      } else if (cmd.kind === "shot_split") {
        const res = await getDesktopClient().unsplitShot({
          projectId: cmd.projectId,
          firstShotId: cmd.firstShotId,
          secondShotId: cmd.secondShotId,
          snapshot: cmd.snapshot,
        });
        if (!res.ok || !res.workspace) throw new Error(res.message || "操作被拒绝");
        applyHistoryWorkspace(session, cmd.projectId, res.workspace);
      } else if (cmd.kind === "shot_duplicate") {
        const nextWs = await getDesktopClient().deleteShot({
          projectId: cmd.projectId,
          shotId: cmd.duplicatedShotId,
        });
        if (!nextWs) throw new Error("操作被拒绝");
        applyHistoryWorkspace(session, cmd.projectId, nextWs);
      } else if (cmd.kind === "episode_subtitle_cues") {
        const res = await getDesktopClient().setEpisodeSubtitleCues({
          projectId: cmd.projectId,
          episodeId: cmd.episodeId,
          subtitleCues: cmd.before,
          ...(cmd.beforeCutDigest !== undefined ? { subtitleCutDigest: cmd.beforeCutDigest } : {}),
        });
        if (!res.ok || !res.workspace) throw new Error(res.message || "操作被拒绝");
        applyHistoryWorkspace(session, cmd.projectId, res.workspace);
      } else if (cmd.kind === "bgm_cues") {
        const res = await getDesktopClient().updateEpisodeBgmCues({
          projectId: cmd.projectId,
          episodeId: cmd.episodeId,
          bgmCues: cmd.before,
        });
        if (!res.ok || !res.workspace) throw new Error(res.message || "操作被拒绝");
        applyHistoryWorkspace(session, cmd.projectId, res.workspace);
      }
      set((s) => ({ undoStack: s.undoStack.filter((item) => item !== cmd), redoStack: s.undoStack.includes(cmd) ? [...s.redoStack, cmd] : s.redoStack }));
      useStudioStore.getState().showToast(`已撤销：${cmd.label}`, 2200);
      return true;
    } catch (err) {
      if (!isCurrentStudioSession(session, cmd.projectId)) return false;
      useStudioStore.getState().showToast(`操作失败：${err instanceof Error ? err.message : String(err)}`);
      return false;
    } finally {
      if (session === studioSessionToken()) set({ replaying: false });
    }
  },

  async redo(episodeIdOverride) {
    const studio = useStudioStore.getState();
    const ws = studio.workspace;
    if (get().replaying || !ws) return false;
    const targetEp = episodeIdOverride !== undefined
      ? episodeIdOverride
      : (studio.activeEpisodeId && ws.episodes.some((e) => e.id === studio.activeEpisodeId) ? studio.activeEpisodeId : null);
    const stack = get().redoStack;
    const idx = findLatestScopedIndex(stack, ws.project.id, targetEp);
    const cmd = idx >= 0 ? stack[idx] : undefined;
    if (!cmd) return false;

    const session = studioSessionToken();
    set({ replaying: true });
    let completedCmd = cmd;
    try {
      if (!(await flushPendingSaves())) throw new Error("存在未保存的修改，请先重试保存");
      if (!isCurrentStudioSession(session, cmd.projectId)) return false;
      if (cmd.kind === "shot_patch") {
        if (cmd.after.selectedVideoTakeId) assertVideoAdoption(useStudioStore.getState().workspace, cmd.projectId, cmd.shotId, cmd.after.selectedVideoTakeId);
        const saved = await replayPatch(cmd.projectId, cmd.after, cmd.before);
        const current = useStudioStore.getState().workspace;
        if (!current || !isCurrentStudioSession(session, cmd.projectId)) throw new Error("作品已切换");
        useStudioStore.getState().applyIncomingWorkspace({ ...current, shots: current.shots.map((shot) => shot.id === saved.id ? saved : shot) });
      } else if (cmd.kind === "take_select") {
        if (cmd.takeKind === "video") assertVideoAdoption(useStudioStore.getState().workspace, cmd.projectId, cmd.shotId, cmd.afterTakeId);
        const nextWs = await getDesktopClient().selectTake({
          projectId: cmd.projectId, shotId: cmd.shotId, takeId: cmd.afterTakeId, kind: cmd.takeKind,
          ...(cmd.beforeState && cmd.afterState ? { selectionRestore: { expected: cmd.beforeState, target: cmd.afterState } } : {}),
        });
        applyHistoryWorkspace(session, cmd.projectId, nextWs);
      } else if (cmd.kind === "shot_move") {
        const nextWs = await getDesktopClient().moveShot({
          projectId: cmd.projectId, shotId: cmd.shotId, direction: cmd.direction,
        });
        applyHistoryWorkspace(session, cmd.projectId, nextWs);
        useStudioStore.setState({ activeShotId: cmd.shotId });
      } else if (cmd.kind === "shot_reorder") {
        const res = await getDesktopClient().reorderEpisodeShots({
          projectId: cmd.projectId,
          episodeId: cmd.episodeId,
          orderedShotIds: cmd.afterOrder,
        });
        if (!res.ok || !res.workspace) throw new Error(res.message || "操作被拒绝");
        applyHistoryWorkspace(session, cmd.projectId, res.workspace);
      } else if (cmd.kind === "shot_split") {
        const res = await getDesktopClient().splitShotAtTime({
          projectId: cmd.projectId,
          shotId: cmd.firstShotId,
          splitOffsetSec: cmd.splitOffsetSec,
        });
        if (!res.ok || !res.workspace) throw new Error(res.message || "操作被拒绝");
        {
          applyHistoryWorkspace(session, cmd.projectId, res.workspace);
          if (res.secondShotId && res.snapshot) {
            completedCmd = { ...cmd, secondShotId: res.secondShotId, snapshot: res.snapshot };
          }
        }
      } else if (cmd.kind === "shot_duplicate") {
        const res = await getDesktopClient().duplicateShot({
          projectId: cmd.projectId,
          shotId: cmd.sourceShotId,
        });
        if (!res.ok || !res.workspace) throw new Error(res.message || "操作被拒绝");
        {
          applyHistoryWorkspace(session, cmd.projectId, res.workspace);
          if (res.newShotId) {
            completedCmd = { ...cmd, duplicatedShotId: res.newShotId };
          }
        }
      } else if (cmd.kind === "episode_subtitle_cues") {
        const res = await getDesktopClient().setEpisodeSubtitleCues({
          projectId: cmd.projectId,
          episodeId: cmd.episodeId,
          subtitleCues: cmd.after,
          ...(cmd.afterCutDigest !== undefined ? { subtitleCutDigest: cmd.afterCutDigest } : {}),
        });
        if (!res.ok || !res.workspace) throw new Error(res.message || "操作被拒绝");
        applyHistoryWorkspace(session, cmd.projectId, res.workspace);
      } else if (cmd.kind === "bgm_cues") {
        const res = await getDesktopClient().updateEpisodeBgmCues({
          projectId: cmd.projectId,
          episodeId: cmd.episodeId,
          bgmCues: cmd.after,
        });
        if (!res.ok || !res.workspace) throw new Error(res.message || "操作被拒绝");
        applyHistoryWorkspace(session, cmd.projectId, res.workspace);
      }
      set((s) => ({ redoStack: s.redoStack.filter((item) => item !== cmd), undoStack: s.redoStack.includes(cmd) ? [...s.undoStack, completedCmd] : s.undoStack }));
      useStudioStore.getState().showToast(`已重做：${cmd.label}`, 2200);
      return true;
    } catch (err) {
      if (!isCurrentStudioSession(session, cmd.projectId)) return false;
      useStudioStore.getState().showToast(`操作失败：${err instanceof Error ? err.message : String(err)}`);
      return false;
    } finally {
      if (session === studioSessionToken()) set({ replaying: false });
    }
  },

  clear() {
    set({ undoStack: [], redoStack: [], replaying: false });
  },
}));

useEditHistoryStore.subscribe((state, previous) => {
  // enterWorkspace clears the in-memory stacks before loading the new project's journal.
  if (!state.undoStack.length && !state.redoStack.length) return;
  if (state.undoStack === previous.undoStack && state.redoStack === previous.redoStack) return;
  const studio = useStudioStore.getState();
  if (!studio.workspace) return;
  const isVideo = (cmd: EditHistoryCommand) => cmd.kind === "take_select" && cmd.takeKind === "video";
  if (![state.undoStack, state.redoStack, previous.undoStack, previous.redoStack].some(stack => stack.some(isVideo))) return;
  if (!saveSelections(studio.workspace, state)) studio.showToast("未能保存版本切换记录，重启后可能无法撤销。");
});
