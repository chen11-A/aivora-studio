import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { X } from "lucide-react";
import { isVideoMediaPath } from "@shared/media-selection";
import { previewSegmentPosition, type EpisodePreviewTimeline } from "@shared/preview-timeline";
import type { ProjectWorkspace } from "@shared/types/domain";
import type { ShotFeedback } from "@shared/types/shot-feedback";
import type { FeedbackAnchor } from "../../components/JianyingRoundtripPanel";
import { studioSessionToken } from "../../store/studio-session";
import { computeLiveTransitionState } from "./timeline-math";
import type { useTimelinePlayback } from "./useTimelinePlayback";

type FeedbackCursor = { shotId: string; episodeId: string; projectId: string; offsetSec: number };

// New feedback follows the selected shot's local offset while the edit is resynchronizing.
export function useFeedbackAnchor(feedback: FeedbackCursor | null, timeline: EpisodePreviewTimeline | null) {
  return useMemo<FeedbackAnchor | null>(() => {
    if (!feedback || !timeline || timeline.projectId !== feedback.projectId ||
        timeline.episodeId !== feedback.episodeId) return null;
    const segment = timeline.windows.find(w => w.shotId === feedback.shotId);
    if (!segment) return null;
    const episodeTimeSec = Math.min(segment.startSec + feedback.offsetSec, Math.max(segment.startSec, segment.endSec - 0.001));
    return { episodeTimeSec, sourceTimeSec: previewSegmentPosition(segment, episodeTimeSec).sourceVideoTimeSec,
      expectedTakeId: segment.visualTakeId, expectedEpisodeDigest: timeline.snapshotKey };
  }, [feedback, timeline]);
}

type ReviewContext = {
  workspace: ProjectWorkspace | null;
  episodeId: string;
  timeline: EpisodePreviewTimeline | null;
  playback: ReturnType<typeof useTimelinePlayback>;
  inspectorShotId: string | undefined;
  active: boolean;
  clearSelection: () => void;
};

// Saved annotations belong to a particular version, not to any frame of the same shot.
function feedbackFrameIssue(item: ShotFeedback, context: ReviewContext): string | null {
  const { workspace, episodeId, timeline, playback } = context;
  if (!context.active || !workspace || !timeline) return "请等待成片时间轴同步后再定位。";
  if (item.projectId !== workspace.project.id || item.episodeId !== episodeId ||
      timeline.projectId !== item.projectId || timeline.episodeId !== episodeId) return "意见不属于当前作品或分集。";
  const segment = playback.segments.find(seg => seg.shot.id === item.shotId && seg.shot.episodeId === episodeId);
  if (!segment) return "原镜头已不在时间轴中。";
  // Legacy text-only notes have no exact timestamp. Keep the existing shot navigation.
  const time = item.episodeTimeSec;
  if (time == null && !item.annotations?.length) return null;
  if (!item.episodeDigest || item.episodeDigest !== timeline.snapshotKey || item.expectedEpisodeDigest !== item.episodeDigest) {
    return "记录意见后分集已修改，请核对原版画面。";
  }
  if (segment.visualIssue || !item.takeId || item.takeId !== item.expectedTakeId || item.takeId !== segment.visualTakeId) {
    return "原画面版本已变更或无法预览。";
  }
  const take = workspace.takes.find(t => t.id === item.takeId && t.shotId === item.shotId);
  if (!take?.mediaPath || !item.mediaSha256 || item.mediaSha256 !== take.mediaSha256) {
    return "无法核对原画面素材，已暂停定位。";
  }
  if (time == null || !Number.isFinite(time) || time < segment.startSec || time >= segment.endSec) {
    return "原帧时间不在本镜范围内。";
  }
  const position = previewSegmentPosition(segment, time);
  if (position.sourceVideoTimeSec !== item.sourceTimeSec || (position.inFreezeTail && isVideoMediaPath(take.mediaPath))) {
    return "无法准确对应源片帧，请在有效画面内重新标注。";
  }
  if (computeLiveTransitionState(playback.segments, time).type !== "none") return "转场中无法单独定位原画面。";
  return null;
}

export function useActiveFeedback(context: ReviewContext) {
  const { workspace, playback, episodeId, inspectorShotId } = context;
  const session = studioSessionToken();
  const scope = JSON.stringify([session, workspace?.project.id, episodeId]);
  const [selected, setSelected] = useState<{ scope: string; note: ShotFeedback } | null>(null);
  const frameIssue = (item: ShotFeedback) => feedbackFrameIssue(item, context);
  const seek = (sec: number, item?: ShotFeedback) => {
    if (session !== studioSessionToken() || (item && frameIssue(item))) return;
    context.clearSelection();
    if (item) playback.pause();
    setSelected(item?.episodeTimeSec != null ? { scope, note: item } : null);
    playback.seekToTime(sec, "instant");
  };

  const note = selected?.note;
  const visible = note && selected?.scope === scope && !playback.playing &&
    note.shotId === inspectorShotId && note.shotId === playback.activeSegment?.shot.id &&
    note.episodeTimeSec === playback.playheadSec && note.sourceTimeSec === playback.sourceVideoTimeSec &&
    !frameIssue(note);
  useEffect(() => {
    if (selected && !visible) setSelected(null);
  }, [selected, visible]);

  return {
    scope, frameIssue, seek,
    overlay: visible && note ? <ActiveFeedbackOverlay key={note.id} feedback={note} onDismiss={() => setSelected(null)} /> : null,
  };
}

// The transport clock changes before a video's asynchronous seek settles. Never put
// a new annotation over the previous decoded frame, or over the prewarmed decoder.
function useFrameTransform(feedback: ShotFeedback) {
  const root = useRef<HTMLDivElement>(null);
  const [transform, setTransform] = useState<string | null>(null);
  useLayoutEffect(() => {
    const stage = root.current?.parentElement;
    if (!stage) return;
    const media = Array.from(stage.children).find((el): el is HTMLVideoElement | HTMLImageElement =>
      (el instanceof HTMLVideoElement && el.dataset.prewarm !== "true") || el instanceof HTMLImageElement);
    if (!media) return;
    const sync = () => {
      let scale = 1;
      if (media instanceof HTMLVideoElement) {
        if (media.error || media.seeking || media.readyState < 2 || !Number.isFinite(media.currentTime) || feedback.sourceTimeSec == null ||
            Math.abs(media.currentTime - feedback.sourceTimeSec) > 0.000001) {
          setTransform(null);
          return;
        }
      } else {
        if (!media.complete || !media.naturalWidth || !media.naturalHeight || !stage.clientWidth || !stage.clientHeight) {
          setTransform(null);
          return;
        }
        // Annotation canvas uses contain. The editor previews still images with cover.
        const ratio = (media.naturalWidth / media.naturalHeight) / (stage.clientWidth / stage.clientHeight);
        scale = Math.max(ratio, 1 / ratio);
      }
      setTransform(media.style.transform + (scale === 1 ? "" : ` scale(${scale})`));
    };
    const events = ["load", "loadeddata", "seeking", "seeked", "timeupdate", "error", "emptied"];
    for (const event of events) media.addEventListener(event, sync);
    const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(sync);
    resize?.observe(stage);
    sync();
    return () => {
      for (const event of events) media.removeEventListener(event, sync);
      resize?.disconnect();
    };
  }, [feedback]);
  return { root, transform };
}

function ActiveFeedbackOverlay({ feedback, onDismiss }: { feedback: ShotFeedback; onDismiss: () => void }) {
  const { root, transform } = useFrameTransform(feedback);
  const annotations = feedback.annotations ?? [];
  return (
    <div ref={root} className="absolute inset-0 z-20 pointer-events-none">
      {transform != null && (
        <div data-testid="editor-active-feedback-overlay" className="absolute inset-0">
          <div className="absolute inset-0" style={{ transform }}>
            {annotations.map((ann, idx) => {
              const rect = ann.kind === "rect";
              const bounds = rect ? { width: `${ann.w! * 100}%`, height: `${ann.h! * 100}%` } : {};
              return (
                <div
                  key={ann.id}
                  className={rect ? "absolute border-2 border-amber-400 bg-amber-400/15" : "absolute"}
                  style={{ left: `${ann.x * 100}%`, top: `${ann.y * 100}%`, ...bounds }}
                >
                  {!rect && <span className="absolute -translate-x-1/2 -translate-y-1/2 w-3 h-3 rounded-full bg-rose-500 border-2 border-white shadow" />}
                  <span className={`absolute ${ann.x > 0.65 ? "right-1" : "left-1"} ${ann.y < 0.1 ? "top-2" : "bottom-full mb-1"} w-max max-w-36 truncate rounded bg-amber-400 px-1 text-[10px] font-semibold text-slate-950 shadow`}>
                    #{idx + 1} {ann.label}
                  </span>
                </div>
              );
            })}
          </div>
          <div className="absolute top-2 left-2 right-2 flex items-center justify-between gap-2 px-2 py-1 rounded-md bg-slate-950/80 border border-amber-400/60 text-white text-[10px]">
            <span className="truncate">审片意见（{annotations.length ? `${annotations.length} 处标注` : "文字"}） {feedback.text}</span>
            <button type="button" onClick={onDismiss} aria-label="隐藏预览圈注" onPointerDown={event => event.stopPropagation()}
              className="pointer-events-auto inline-flex items-center gap-0.5 text-amber-300 hover:text-white shrink-0 cursor-pointer">
              <X className="w-3 h-3" />
              隐藏
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
