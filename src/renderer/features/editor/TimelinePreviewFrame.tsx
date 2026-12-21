import { useMemo, type ReactNode } from "react";
import { isVideoMediaPath, resolveActivePreservedNativeAudio } from "@shared/media-selection";
import { previewDipAudioGain } from "@shared/preview-timeline";
import type { ProjectWorkspace } from "@shared/types/domain";
import { resolveEffectiveColorGrade } from "@shared/types/v24-cinematics";
import { getDesktopClient } from "../../lib/desktop-client";
import { EditorLivePreviewOverlay } from "./EditorLivePreviewOverlay";
import { computeLiveCinematicPreview, EditorSafeZoneOverlay } from "./EditorSafeZoneOverlay";
import { computeLiveTransitionState } from "./timeline-math";
import { TimelinePreviewMedia, TimelinePreviewPreservedAudio, TimelinePreviewSpeech } from "./TimelinePreviewMedia";
import type { useTimelinePlayback } from "./useTimelinePlayback";

/** One picture/dialogue transport for both the editor and the storyboard rehearsal.
 * Music, SFX, final captions and packaging remain the editor's responsibility. */
export function TimelinePreviewFrame(props: {
  workspace: ProjectWorkspace;
  playback: ReturnType<typeof useTimelinePlayback>;
  fallback: ReactNode;
  safeZoneVisible?: boolean;
  lastTriggeredSfx?: React.ComponentProps<typeof EditorLivePreviewOverlay>["lastTriggeredSfx"];
}) {
  const { workspace, playback, fallback, safeZoneVisible = false, lastTriggeredSfx = null } = props;
  const client = getDesktopClient();
  const resolveSrc = (mediaPath: string | null | undefined) => {
    if (!mediaPath) return null;
    return mediaPath.startsWith("data:") ? mediaPath : client.mediaUrl(workspace.project.id, mediaPath);
  };

  const currentShot = playback.activeSegment?.shot ?? null;
  const currentTake = workspace.takes.find((t) => t.id === playback.activeSegment?.visualTakeId);
  const currentSpeech = playback.activeSegment?.speechTakeId;
  const episodeColorGrade = workspace.episodes.find((e) => e.id === currentShot?.episodeId)?.colorGradePreset ?? "none";
  const previewSrc = playback.activeSegment?.visualIssue ? null : resolveSrc(currentTake?.mediaPath);
  const previewIsVideo = isVideoMediaPath(currentTake?.mediaPath);
  const effectiveShotGrade = resolveEffectiveColorGrade(episodeColorGrade, currentShot?.colorGradePreset);
  const liveTransition = useMemo(
    () => computeLiveTransitionState(playback.segments, playback.playheadSec),
    [playback.segments, playback.playheadSec],
  );
  const liveCinematic = useMemo(
    () =>
      computeLiveCinematicPreview({
        colorGrade: effectiveShotGrade,
        reframe: currentShot?.reframe,
        impactFx: currentShot?.impactFx,
        offsetInShotSec: playback.offsetInShotSec,
        inFreezeTail: playback.inFreezeTail,
      }),
    [effectiveShotGrade, currentShot?.reframe, currentShot?.impactFx, playback.offsetInShotSec, playback.inFreezeTail],
  );
  const incomingSegment = liveTransition.type === "dissolve"
    ? playback.segments.find((seg) => seg.shot.id === liveTransition.incomingShotId) ?? null : null;
  const incomingTake = workspace.takes.find((t) => t.id === incomingSegment?.visualTakeId);
  const incomingSrc = incomingSegment?.visualIssue ? null : resolveSrc(incomingTake?.mediaPath);
  const blend = liveTransition.type === "dissolve" ? liveTransition.blendOpacity : 0;
  const dipGainFor = (index: number) => previewDipAudioGain(playback.segments, index, playback.playheadSec);
  const audible = playback.segments.filter((seg) =>
    playback.playheadSec >= seg.startSec && playback.playheadSec < seg.endSec,
  );
  const clipGain = (shot: typeof currentShot, hasSpeech: boolean) => {
    if (!shot || shot.nativeAudioEnabled === false) return 0;
    const mode = shot.audioMode ?? "auto";
    if (mode === "native_dialogue") return 1;
    if (mode === "ambient_plus_vo") return hasSpeech ? Math.pow(10, -10 / 20) : 1;
    return hasSpeech ? 0 : 1;
  };
  return (
    <>
      {previewSrc && playback.activeSegment ? (
        <TimelinePreviewMedia key={currentTake?.id} src={previewSrc} isVideo={previewIsVideo}
          segment={playback.activeSegment} timeSec={playback.playheadSec} playing={playback.playing}
          volume={clipGain(currentShot, Boolean(currentSpeech)) * (1 - blend) * dipGainFor(playback.activeSegment.index)}
          style={liveCinematic.mediaStyle} alt={currentShot?.title} />
      ) : fallback}
      {incomingSrc && incomingSegment && (
        <div data-testid="live-transition-dissolve" className="pointer-events-none absolute inset-0 z-10" style={{ opacity: blend }}>
          <TimelinePreviewMedia key={incomingTake?.id} src={incomingSrc} isVideo={isVideoMediaPath(incomingTake?.mediaPath)}
            segment={incomingSegment} timeSec={playback.playheadSec} playing={playback.playing}
            volume={clipGain(incomingSegment.shot, Boolean(incomingSegment.speechTakeId)) * blend * dipGainFor(incomingSegment.index)} />
        </div>
      )}
      <EditorLivePreviewOverlay transition={liveTransition} lastTriggeredSfx={lastTriggeredSfx} />
      <EditorSafeZoneOverlay visible={safeZoneVisible} aspectRatio={workspace.project.aspectRatio} flashOpacity={liveCinematic.flashOpacity} inFreezeTail={playback.inFreezeTail} />
      {audible.map((seg) => {
        if (!seg.speechTakeId || seg.shot.audioMode === "native_dialogue") return null;
        const take = workspace.takes.find((t) => t.id === seg.speechTakeId);
        const src = resolveSrc(take?.mediaPath);
        const volume = (seg === incomingSegment ? blend : 1 - blend) * dipGainFor(seg.index);
        return src ? <TimelinePreviewSpeech key={seg.shot.id} src={src} segment={seg} timeSec={playback.playheadSec} playing={playback.playing} volume={volume} /> : null;
      })}
      {audible.map((seg) => {
        const pna = resolveActivePreservedNativeAudio(seg.shot, Boolean(seg.speechTakeId));
        if (!pna) return null;
        const src = resolveSrc(pna.mediaPath);
        const db = (seg.speechTakeId ? -10 : 0) + (pna.gainDb ?? 0);
        const volume = Math.pow(10, db / 20) * (seg === incomingSegment ? blend : 1 - blend) * dipGainFor(seg.index);
        return src ? <TimelinePreviewPreservedAudio key={`pna_${seg.shot.id}`} src={src} preserved={pna} segment={seg} timeSec={playback.playheadSec} playing={playback.playing} volume={volume} /> : null;
      })}
    </>
  );
}
