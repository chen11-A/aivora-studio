import { isEpisodeSubtitleTrackStale } from "@shared/episode-subtitle-track";
import { useEffect, type RefObject } from "react";
import type { ProjectWorkspace } from "@shared/types/domain";
import { rememberPosition, useTaskNavigation, takeTaskFocus } from "../../store/task-navigation";
import { addressProblem, jobTargets } from "../../store/task-target";
import { useAiGenerationStore } from "../../store/useAiGenerationStore";
import { useStudioStore } from "../../store/useStudioStore";
import type { useTimelinePlayback } from "./useTimelinePlayback";
import type { EditorInspectorTab } from "./EditorInspectorPanel";

type Editor = {
  workspace: ProjectWorkspace | null;
  effectiveEpId: string;
  playback: ReturnType<typeof useTimelinePlayback>;
  synced: boolean;
  inspectorTab: EditorInspectorTab;
  setInspectorTab: (tab: EditorInspectorTab) => void;
  selectedInspectorShotId: string | null;
  setSelectedInspectorShotId: (id: string | null) => void;
  initialFocusSyncedEpRef: RefObject<string>;
  restoringShotRef: RefObject<string | null>;
};

export function useEditorTaskFocus(editor: Editor) {
  const pending = useTaskNavigation(s => s.pending);
  const { workspace, effectiveEpId, playback, synced, inspectorTab, selectedInspectorShotId } = editor;
  useEffect(() => {
    if (!workspace || !pending || pending.stage !== "editor" || useTaskNavigation.getState().pending !== pending) return;
    const store = useStudioStore.getState();
    if (store.activeStage !== "editor" || store.activeEpisodeId !== effectiveEpId ||
        pending.episodeId !== effectiveEpId || pending.projectId !== workspace.project.id) return;
    if (pending.tab) editor.setInspectorTab(pending.tab);
    if (!synced) return;
    takeTaskFocus(pending);
    const issue = addressProblem(workspace, pending);
    if (issue) { store.showToast(issue); return; }
    if (pending.episodeCue) {
      const episode = workspace.episodes.find(e => e.id === effectiveEpId);
      const time = pending.episodeCue.startSec;
      if (!episode || isEpisodeSubtitleTrackStale(workspace, episode) || time >= playback.totalSec) {
        store.showToast("整集字幕时钟已变化或超出裁窗，请重新核对。");
        return;
      }
      playback.pause();
      editor.initialFocusSyncedEpRef.current = effectiveEpId;
      const atCursor = playback.segments.find(win => time < win.endSec)?.shot.id;
      editor.restoringShotRef.current = atCursor === playback.activeSegment?.shot.id ? null : atCursor ?? null;
      editor.setSelectedInspectorShotId(null);
      playback.seekToTime(time, "instant");
      return;
    }
    if (!pending.shotId) return;
    const cursorId = pending.cursorShotId ?? pending.shotId;
    const index = playback.segments.findIndex(seg => seg.shot.id === cursorId);
    const segment = playback.segments[index];
    if (!segment) { store.showToast("原镜头不在当前时间轴，未移动游标。"); return; }
    const offset = pending.offsetSec ?? 0;
    if (offset > segment.durationSec) { store.showToast("原游标超出新的裁窗，未恢复旧位置。"); return; }
    if (pending.turnId) {
      const job = useAiGenerationStore.getState().jobs.find(row =>
        workspace.takes.some(take => take.id === pending.takeId && take.jobId === row.id));
      const stillMatches = job && jobTargets(workspace, job).routes.some(route =>
        route.address.turnId === pending.turnId && route.address.offsetSec === pending.offsetSec &&
        route.address.takeId === pending.takeId && route.address.shotId === pending.shotId);
      if (!stillMatches || segment.speechTakeId !== pending.takeId || offset >= segment.durationSec) {
        store.showToast("原对白已变化或不在有效裁窗内，请复核当前声音和字幕。");
        return;
      }
    }
    playback.pause();
    editor.initialFocusSyncedEpRef.current = effectiveEpId;
    // A line can start inside a dissolve. Keep the outgoing frame active,
    // but inspect the incoming shot and seek to the exact time of its line.
    const time = Math.min(segment.endSec, segment.startSec + offset);
    const indexAtTime = playback.segments.findIndex(win => time < win.endSec);
    const atCursor = playback.segments[indexAtTime]?.shot.id ?? cursorId;
    if (pending.turnId || pending.cursorShotId) {
      editor.restoringShotRef.current = atCursor;
      editor.setSelectedInspectorShotId(pending.shotId === atCursor ? null : pending.shotId);
      playback.seekToTime(time, "instant");
    } else {
      editor.restoringShotRef.current = cursorId;
      editor.setSelectedInspectorShotId(null);
      playback.seekToShot(index, offset, "instant");
    }
    if (editor.restoringShotRef.current === playback.activeSegment?.shot.id) editor.restoringShotRef.current = null;
  }, [editor, pending, synced, workspace, effectiveEpId, playback]);

  useEffect(() => {
    if (!workspace || !synced || pending || editor.restoringShotRef.current || !playback.activeSegment) return;
    const store = useStudioStore.getState();
    if (store.activeStage !== "editor" || store.activeEpisodeId !== effectiveEpId) return;
    const cursorShotId = playback.activeSegment.shot.id;
    rememberPosition({ projectId: workspace.project.id, episodeId: effectiveEpId, stage: "editor",
      shotId: selectedInspectorShotId ?? cursorShotId, tab: inspectorTab, cursorShotId, offsetSec: playback.offsetInShotSec });
  }, [workspace, synced, pending, editor.restoringShotRef, effectiveEpId, playback.activeSegment,
    playback.offsetInShotSec, selectedInspectorShotId, inspectorTab]);
}
