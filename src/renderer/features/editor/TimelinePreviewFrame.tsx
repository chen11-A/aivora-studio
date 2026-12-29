import { useReviewedImpact } from "./useReviewedImpact";
import { liveRhythmSrc } from "@shared/rhythm-cards";
import { useMemo, type ReactNode } from "react";
import { isVideoMediaPath, resolveActivePreservedNativeAudio } from "@shared/media-selection";
import { previewDipAudioGain } from "@shared/preview-timeline";
import type { ProjectWorkspace } from "@shared/types/domain";
import { resolveEffectiveColorGrade } from "@shared/types/v24-cinematics";
import { getDesktopClient } from "../../lib/desktop-client";
import { resolvePrewarmCandidate } from "./DualBufferedPreviewStage";
import { EditorLivePreviewOverlay } from "./EditorLivePreviewOverlay";
import { computeLiveCinematicPreview, EditorSafeZoneOverlay } from "./EditorSafeZoneOverlay";
import { computeLiveTransitionState } from "./timeline-math";
import { TimelinePreviewMedia, TimelinePreviewPreservedAudio, TimelinePreviewSpeech } from "./TimelinePreviewMedia";
import type { TimelineSegment, useTimelinePlayback } from "./useTimelinePlayback";

// A saved dub stays selected so switching modes is reversible. Only an audible
// dub should suppress preserved dialogue or duck the ambience underneath it.
function activeSpeechId(segment: TimelineSegment) {
  return segment.shot.audioMode === "native_dialogue" ? null : segment.speechTakeId;
}

function clipGain(segment: TimelineSegment) {
  const { shot } = segment;
  if (shot.nativeAudioEnabled === false || shot.audioMode === "tts_dub") return 0;
  if (!activeSpeechId(segment)) return 1;
  return shot.audioMode === "ambient_plus_vo" ? Math.pow(10, -10 / 20) : 0;
}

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

  const takeById = useMemo(
    () => new Map(workspace.takes.map((t) => [t.id, t])),
    [workspace.takes],
  );
  const currentShot = playback.activeSegment?.shot ?? null;
  const currentTake = playback.activeSegment?.visualTakeId ? takeById.get(playback.activeSegment.visualTakeId) : undefined;
  const episodeColorGrade = workspace.episodes.find((e) => e.id === currentShot?.episodeId)?.colorGradePreset ?? "none";
  const previewSrc = playback.activeSegment?.visualIssue ? null :
    liveRhythmSrc(currentShot, currentTake, workspace.project.aspectRatio, playback.activeSegment?.durationSec) ?? resolveSrc(currentTake?.mediaPath);
  const previewIsVideo = isVideoMediaPath(currentTake?.mediaPath);
  const effectiveShotGrade = resolveEffectiveColorGrade(episodeColorGrade, currentShot?.colorGradePreset);
  const liveTransition = useMemo(
    () => computeLiveTransitionState(playback.segments, playback.playheadSec),
    [playback.segments, playback.playheadSec],
  );
  const reviewedImpact = useReviewedImpact(workspace.project.id, currentShot, currentTake, playback.playing);
  const liveCinematic = useMemo(
    () =>
      computeLiveCinematicPreview({
        colorGrade: effectiveShotGrade,
        reframe: currentShot?.reframe,
        impactFx: reviewedImpact,
        aspectRatio: workspace.project.aspectRatio,
        offsetInShotSec: playback.offsetInShotSec,
        inFreezeTail: playback.inFreezeTail,
        isStillImage: Boolean(previewSrc && !previewIsVideo),
        cameraMove: currentShot?.cameraMove,
        shotDurationSec: playback.activeSegment?.durationSec,
      }),
    [
      effectiveShotGrade,
      currentShot?.reframe,
      reviewedImpact,
      workspace.project.aspectRatio,
      currentShot?.cameraMove,
      playback.offsetInShotSec,
      playback.inFreezeTail,
      playback.activeSegment?.durationSec,
      previewSrc,
      previewIsVideo,
    ],
  );
  const incomingSegment = liveTransition.type === "dissolve"
    ? playback.segments.find((seg) => seg.shot.id === liveTransition.incomingShotId) ?? null : null;
  const incomingTake = incomingSegment?.visualTakeId ? takeById.get(incomingSegment.visualTakeId) : undefined;
  const incomingSrc = incomingSegment?.visualIssue ? null :
    liveRhythmSrc(incomingSegment?.shot, incomingTake, workspace.project.aspectRatio, incomingSegment?.durationSec) ?? resolveSrc(incomingTake?.mediaPath);
  const incomingImpact = useReviewedImpact(workspace.project.id, incomingSegment?.shot, incomingTake, playback.playing);
  const incomingStyle = incomingSegment ? computeLiveCinematicPreview({
    colorGrade: resolveEffectiveColorGrade(episodeColorGrade, incomingSegment.shot.colorGradePreset),
    reframe: incomingSegment.shot.reframe, impactFx: incomingImpact, aspectRatio: workspace.project.aspectRatio,
    offsetInShotSec: Math.max(0, playback.playheadSec - incomingSegment.startSec),
    isStillImage: !isVideoMediaPath(incomingTake?.mediaPath),
    cameraMove: incomingSegment.shot.cameraMove, shotDurationSec: incomingSegment.durationSec,
  }).mediaStyle : undefined;
  const blend = liveTransition.type === "dissolve" ? liveTransition.blendOpacity : 0;

  // Dual-<video> decoder pre-warming 1.5s ahead of cut during active playback
  const prewarmSeg = useMemo(
    () =>
      resolvePrewarmCandidate({
        segments: playback.segments,
        activeSegment: playback.activeSegment,
        playheadSec: playback.playheadSec,
        playing: playback.playing,
        inDissolve: liveTransition.type === "dissolve",
      }),
    [playback.segments, playback.activeSegment, playback.playheadSec, playback.playing, liveTransition.type],
  );
  const prewarmTake = prewarmSeg?.visualTakeId ? takeById.get(prewarmSeg.visualTakeId) : undefined;
  const prewarmSrc = prewarmTake && isVideoMediaPath(prewarmTake.mediaPath) ? resolveSrc(prewarmTake.mediaPath) : null;

  const dipGainFor = (index: number) => previewDipAudioGain(playback.segments, index, playback.playheadSec);

  // J/L-Cut (`shot.audioJcutSec`) real-time audio windowing:
  // - Negative `audioJcutSec` (J-Cut): incoming shot's dialogue enters early by `|jcut|` seconds before `seg.startSec`.
  // - Positive `audioJcutSec` (L-Cut): current shot's dialogue trails by `+jcut` seconds past `seg.endSec`.
  const audible = playback.segments.flatMap((seg) => {
    const jcut = seg.shot.audioJcutSec ?? 0;
    const audioStartSec = Math.max(0, seg.startSec + Math.min(0, jcut));
    const audioEndSec = seg.endSec + Math.max(0, jcut);
    if (playback.playheadSec >= audioStartSec && playback.playheadSec < audioEndSec) {
      return [{ seg, audioStartSec, speechId: activeSpeechId(seg) }];
    }
    return [];
  });

  return (
    <>
      {previewSrc && playback.activeSegment ? (
        <TimelinePreviewMedia key={currentTake?.id} src={previewSrc} isVideo={previewIsVideo}
          segment={playback.activeSegment} timeSec={playback.playheadSec} playing={playback.playing}
          shuttleSpeed={playback.shuttleSpeed}
          volume={clipGain(playback.activeSegment) * (1 - blend) * dipGainFor(playback.activeSegment.index)}
          style={liveCinematic.mediaStyle} alt={currentShot?.title} />
      ) : fallback}
      {incomingSrc && incomingSegment && (
        <div data-testid="live-transition-dissolve" className="pointer-events-none absolute inset-0 z-10" style={{ opacity: blend }}>
          <TimelinePreviewMedia key={incomingTake?.id} src={incomingSrc} isVideo={isVideoMediaPath(incomingTake?.mediaPath)}
            segment={incomingSegment} style={incomingStyle} timeSec={playback.playheadSec} playing={playback.playing}
            shuttleSpeed={playback.shuttleSpeed}
            volume={clipGain(incomingSegment) * blend * dipGainFor(incomingSegment.index)} />
        </div>
      )}
      {prewarmSeg && prewarmTake && prewarmSrc && (
        // Reuse the keyed decoder at the cut.
        <TimelinePreviewMedia key={prewarmTake.id} src={prewarmSrc} isVideo prewarm
          segment={prewarmSeg} timeSec={prewarmSeg.startSec} playing={false} volume={0} />
      )}
      <EditorLivePreviewOverlay transition={liveTransition} lastTriggeredSfx={lastTriggeredSfx} />
      <EditorSafeZoneOverlay visible={safeZoneVisible} aspectRatio={workspace.project.aspectRatio} flashOpacity={liveCinematic.flashOpacity} inFreezeTail={playback.inFreezeTail} />
      {audible.map(({ seg, audioStartSec, speechId }) => {
        if (!speechId) return null;
        const take = takeById.get(speechId);
        const src = resolveSrc(take?.mediaPath);
        const baseVol = incomingSegment ? (seg === incomingSegment ? blend : 1 - blend) : 1;
        const volume = baseVol * dipGainFor(seg.index);
        return src ? (
          <TimelinePreviewSpeech
            key={seg.shot.id}
            src={src}
            segment={seg}
            audioStartSec={audioStartSec}
            timeSec={playback.playheadSec}
            playing={playback.playing}
            volume={volume}
          />
        ) : null;
      })}
      {audible.map(({ seg, speechId }) => {
        if (seg.shot.audioMode === "tts_dub") return null;
        const pna = resolveActivePreservedNativeAudio(seg.shot, Boolean(speechId));
        if (!pna) return null;
        const src = resolveSrc(pna.mediaPath);
        const db = (speechId ? -10 : 0) + (pna.gainDb ?? 0);
        const baseVol = incomingSegment ? (seg === incomingSegment ? blend : 1 - blend) : 1;
        const volume = Math.pow(10, db / 20) * baseVol * dipGainFor(seg.index);
        return src ? <TimelinePreviewPreservedAudio key={`pna_${seg.shot.id}`} src={src} preserved={pna} segment={seg} timeSec={playback.playheadSec} playing={playback.playing} volume={volume} /> : null;
      })}
    </>
  );
}
