import { create } from "zustand";
import type { EpisodeBgmCue, EpisodeSubtitleCue, Shot, UpdateShotInput } from "@shared/types/domain";
import type { ShotSplitRestoreSnapshot } from "@shared/types/v24-ipc";
import { takeSelectionSnapshot, type TakeSelectionSnapshot } from "@shared/take-selection-history";
import { getDesktopClient } from "../lib/desktop-client";
import { flushPendingSaves, useStudioStore } from "./useStudioStore";

export type EditHistoryCommand =
  | { kind: "shot_patch"; projectId: string; shotId: string; label: string; timestampMs: number; before: Omit<UpdateShotInput, "projectId">; after: Omit<UpdateShotInput, "projectId"> }
  | { kind: "bgm_cues"; projectId: string; episodeId: string; label: string; timestampMs: number; before: EpisodeBgmCue[]; after: EpisodeBgmCue[] }
  | { kind: "episode_subtitle_cues"; projectId: string; episodeId: string; label: string; timestampMs: number; before: EpisodeSubtitleCue[]; after: EpisodeSubtitleCue[]; beforeCutDigest?: string | null; afterCutDigest?: string | null }
  | { kind: "shot_reorder"; projectId: string; episodeId: string; label: string; timestampMs: number; beforeOrder: string[]; afterOrder: string[] }
  | { kind: "shot_split"; projectId: string; episodeId: string; firstShotId: string; secondShotId: string; splitOffsetSec: number; snapshot: ShotSplitRestoreSnapshot; label: string; timestampMs: number }
  | { kind: "shot_duplicate"; projectId: string; episodeId: string; sourceShotId: string; duplicatedShotId: string; label: string; timestampMs: number }
  | { kind: "take_select"; projectId: string; shotId: string; takeKind: "image" | "video" | "speech"; beforeTakeId: string | null; afterTakeId: string; beforeState?: TakeSelectionSnapshot; afterState?: TakeSelectionSnapshot; label: string; timestampMs: number }
  | { kind: "shot_move"; projectId: string; shotId: string; direction: "up" | "down"; label: string; timestampMs: number };

const MAX_HISTORY = 50;
const COALESCE_MS = 750;

function extractShotBeforePatch(shot: Shot, patch: Omit<UpdateShotInput, "projectId">): Omit<UpdateShotInput, "projectId"> {
  const before: Record<string, unknown> = { shotId: shot.id };
  for (const key of Object.keys(patch)) {
    if (key !== "shotId") before[key] = (shot as Record<string, unknown>)[key];
  }
  return before as Omit<UpdateShotInput, "projectId">;
}

function samePatchKeys(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  return Object.keys(a).sort().join(",") === Object.keys(b).sort().join(",");
}

function applyHistoryWorkspace(projectId: string, incoming: NonNullable<ReturnType<typeof useStudioStore.getState>["workspace"]>): void {
  if (useStudioStore.getState().workspace?.project.id !== projectId || incoming.project.id !== projectId)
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
  undo: () => Promise<boolean>;
  redo: () => Promise<boolean>;
  clear: () => void;
}

function inferShotPatchLabel(patch: Omit<UpdateShotInput, "projectId">): string {
  if ("trimInSec" in patch || "trimOutSec" in patch) return "裁切入出点";
  if ("playbackRate" in patch) return "调整镜头变速";
  if ("freezeTailSec" in patch) return "调整末帧定格";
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
      set({ undoStack: [...stack.slice(0, -1), merged], redoStack: [] });
      return;
    }
    const cmd: EditHistoryCommand = {
      kind: "shot_patch",
      projectId,
      shotId: patch.shotId,
      label: label ?? inferShotPatchLabel(patch),
      timestampMs: now,
      before,
      after: { ...patch },
    };
    set({ undoStack: [...stack.slice(-(MAX_HISTORY - 1)), cmd], redoStack: [] });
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
      redoStack: [],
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
      set({ undoStack: [...stack.slice(0, -1), merged], redoStack: [] });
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
    set({ undoStack: [...stack.slice(-(MAX_HISTORY - 1)), cmd], redoStack: [] });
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
      redoStack: [],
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
      redoStack: [],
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
      redoStack: [],
    }));
  },

  recordTakeSelect({ projectId, shotId, takeKind, beforeTakeId, afterTakeId, beforeShot, afterShot, label }) {
    if (beforeTakeId === afterTakeId || !beforeTakeId) return;
    const cmd: EditHistoryCommand = {
      kind: "take_select",
      projectId,
      shotId,
      takeKind,
      beforeTakeId,
      afterTakeId,
      ...(takeKind === "video" && beforeShot && afterShot ? { beforeState: takeSelectionSnapshot(beforeShot), afterState: takeSelectionSnapshot(afterShot) } : {}),
      label: label ?? "切换采用版本",
      timestampMs: Date.now(),
    };
    set((s) => ({ undoStack: [...s.undoStack.slice(-(MAX_HISTORY - 1)), cmd], redoStack: [] }));
  },

  recordShotMove({ projectId, shotId, direction, label }) {
    const cmd: EditHistoryCommand = {
      kind: "shot_move",
      projectId,
      shotId,
      direction,
      label: label ?? (direction === "up" ? "上移镜头" : "下移镜头"),
      timestampMs: Date.now(),
    };
    set((s) => ({ undoStack: [...s.undoStack.slice(-(MAX_HISTORY - 1)), cmd], redoStack: [] }));
  },

  async undo() {
    const stack = get().undoStack;
    const cmd = stack[stack.length - 1];
    const ws = useStudioStore.getState().workspace;
    if (get().replaying || !cmd || !ws || ws.project.id !== cmd.projectId) return false;

    set({ replaying: true });
    try {
      if (!(await flushPendingSaves())) throw new Error("存在未保存的修改，请先重试保存");
      if (cmd.kind === "shot_patch") {
        const saved = await getDesktopClient().updateShot({ projectId: cmd.projectId, ...cmd.before });
        const current = useStudioStore.getState().workspace;
        if (!current || current.project.id !== cmd.projectId) throw new Error("作品已切换");
        useStudioStore.getState().applyIncomingWorkspace({ ...current, shots: current.shots.map((shot) => shot.id === saved.id ? saved : shot) });
      } else if (cmd.kind === "take_select" && cmd.beforeTakeId) {
        const nextWs = await getDesktopClient().selectTake({
          projectId: cmd.projectId, shotId: cmd.shotId, takeId: cmd.beforeTakeId, kind: cmd.takeKind,
          ...(cmd.beforeState && cmd.afterState ? { selectionRestore: { expected: cmd.afterState, target: cmd.beforeState } } : {}),
        });
        applyHistoryWorkspace(cmd.projectId, nextWs);
      } else if (cmd.kind === "shot_move") {
        const nextWs = await getDesktopClient().moveShot({
          projectId: cmd.projectId, shotId: cmd.shotId, direction: cmd.direction === "up" ? "down" : "up",
        });
        applyHistoryWorkspace(cmd.projectId, nextWs);
        useStudioStore.setState({ activeShotId: cmd.shotId });
      } else if (cmd.kind === "shot_reorder") {
        const res = await getDesktopClient().reorderEpisodeShots({
          projectId: cmd.projectId,
          episodeId: cmd.episodeId,
          orderedShotIds: cmd.beforeOrder,
        });
        if (!res.ok || !res.workspace) throw new Error(res.message || "操作被拒绝");
        applyHistoryWorkspace(cmd.projectId, res.workspace);
      } else if (cmd.kind === "shot_split") {
        const res = await getDesktopClient().unsplitShot({
          projectId: cmd.projectId,
          firstShotId: cmd.firstShotId,
          secondShotId: cmd.secondShotId,
          snapshot: cmd.snapshot,
        });
        if (!res.ok || !res.workspace) throw new Error(res.message || "操作被拒绝");
        applyHistoryWorkspace(cmd.projectId, res.workspace);
      } else if (cmd.kind === "shot_duplicate") {
        const nextWs = await getDesktopClient().deleteShot({
          projectId: cmd.projectId,
          shotId: cmd.duplicatedShotId,
        });
        if (!nextWs) throw new Error("操作被拒绝");
        applyHistoryWorkspace(cmd.projectId, nextWs);
      } else if (cmd.kind === "episode_subtitle_cues") {
        const res = await getDesktopClient().setEpisodeSubtitleCues({
          projectId: cmd.projectId,
          episodeId: cmd.episodeId,
          subtitleCues: cmd.before,
          ...(cmd.beforeCutDigest !== undefined ? { subtitleCutDigest: cmd.beforeCutDigest } : {}),
        });
        if (!res.ok || !res.workspace) throw new Error(res.message || "操作被拒绝");
        applyHistoryWorkspace(cmd.projectId, res.workspace);
      } else if (cmd.kind === "bgm_cues") {
        const res = await getDesktopClient().updateEpisodeBgmCues({
          projectId: cmd.projectId,
          episodeId: cmd.episodeId,
          bgmCues: cmd.before,
        });
        if (!res.ok || !res.workspace) throw new Error(res.message || "操作被拒绝");
        applyHistoryWorkspace(cmd.projectId, res.workspace);
      }
      set((s) => ({ undoStack: s.undoStack.filter((item) => item !== cmd), redoStack: s.undoStack.at(-1) === cmd ? [...s.redoStack, cmd] : s.redoStack }));
      useStudioStore.getState().showToast(`已撤销：${cmd.label}`, 2200);
      return true;
    } catch (err) {
      useStudioStore.getState().showToast(`操作失败：${err instanceof Error ? err.message : String(err)}`);
      return false;
    } finally {
      set({ replaying: false });
    }
  },

  async redo() {
    const stack = get().redoStack;
    const cmd = stack[stack.length - 1];
    const ws = useStudioStore.getState().workspace;
    if (get().replaying || !cmd || !ws || ws.project.id !== cmd.projectId) return false;

    set({ replaying: true });
    let completedCmd = cmd;
    try {
      if (!(await flushPendingSaves())) throw new Error("存在未保存的修改，请先重试保存");
      if (cmd.kind === "shot_patch") {
        const saved = await getDesktopClient().updateShot({ projectId: cmd.projectId, ...cmd.after });
        const current = useStudioStore.getState().workspace;
        if (!current || current.project.id !== cmd.projectId) throw new Error("作品已切换");
        useStudioStore.getState().applyIncomingWorkspace({ ...current, shots: current.shots.map((shot) => shot.id === saved.id ? saved : shot) });
      } else if (cmd.kind === "take_select") {
        const nextWs = await getDesktopClient().selectTake({
          projectId: cmd.projectId, shotId: cmd.shotId, takeId: cmd.afterTakeId, kind: cmd.takeKind,
          ...(cmd.beforeState && cmd.afterState ? { selectionRestore: { expected: cmd.beforeState, target: cmd.afterState } } : {}),
        });
        applyHistoryWorkspace(cmd.projectId, nextWs);
      } else if (cmd.kind === "shot_move") {
        const nextWs = await getDesktopClient().moveShot({
          projectId: cmd.projectId, shotId: cmd.shotId, direction: cmd.direction,
        });
        applyHistoryWorkspace(cmd.projectId, nextWs);
        useStudioStore.setState({ activeShotId: cmd.shotId });
      } else if (cmd.kind === "shot_reorder") {
        const res = await getDesktopClient().reorderEpisodeShots({
          projectId: cmd.projectId,
          episodeId: cmd.episodeId,
          orderedShotIds: cmd.afterOrder,
        });
        if (!res.ok || !res.workspace) throw new Error(res.message || "操作被拒绝");
        applyHistoryWorkspace(cmd.projectId, res.workspace);
      } else if (cmd.kind === "shot_split") {
        const res = await getDesktopClient().splitShotAtTime({
          projectId: cmd.projectId,
          shotId: cmd.firstShotId,
          splitOffsetSec: cmd.splitOffsetSec,
        });
        if (!res.ok || !res.workspace) throw new Error(res.message || "操作被拒绝");
        {
          applyHistoryWorkspace(cmd.projectId, res.workspace);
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
          applyHistoryWorkspace(cmd.projectId, res.workspace);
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
        applyHistoryWorkspace(cmd.projectId, res.workspace);
      } else if (cmd.kind === "bgm_cues") {
        const res = await getDesktopClient().updateEpisodeBgmCues({
          projectId: cmd.projectId,
          episodeId: cmd.episodeId,
          bgmCues: cmd.after,
        });
        if (!res.ok || !res.workspace) throw new Error(res.message || "操作被拒绝");
        applyHistoryWorkspace(cmd.projectId, res.workspace);
      }
      set((s) => ({ redoStack: s.redoStack.filter((item) => item !== cmd), undoStack: [...s.undoStack, completedCmd] }));
      useStudioStore.getState().showToast(`已重做：${cmd.label}`, 2200);
      return true;
    } catch (err) {
      useStudioStore.getState().showToast(`操作失败：${err instanceof Error ? err.message : String(err)}`);
      return false;
    } finally {
      set({ replaying: false });
    }
  },

  clear() {
    set({ undoStack: [], redoStack: [], replaying: false });
  },
}));
