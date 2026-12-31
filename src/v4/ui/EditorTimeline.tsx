import { useLayoutEffect, useMemo, useRef, useState, type DragEvent } from "react";
import type { DesktopRequest, DesktopResponse, HandoffFormat, RevisionEdit, Snapshot } from "../app/contracts";
import { isRetimed, ticksToSeconds, type RenderPlan, type TimelineClip } from "../timeline";
import { AudioInspector } from "./AudioInspector";
import { HandoffPanel } from "./HandoffPanel";
import { ObservationHistory, ObservationPanel } from "./ObservationPanel";
import { OverlayPanel } from "./OverlayPanel";
import { PortableDelivery } from "./PortableDelivery";
import { StageGuidePanel } from "./StageGuidePanel";
import { SequenceReview } from "./SequenceReview";
import { SubtitlePanel } from "./SubtitlePanel";

type DraggedClip = {
  clipId: string;
  projectId: string;
  revision: number;
  episodeId: string | null | undefined;
  frame: number;
  selectedId: string | undefined;
};
type DropEdge = "before" | "after";
const CLIP_DRAG = "application/x-aivora-clip";

interface Props {
  snapshot: Snapshot;
  plan: RenderPlan;
  clips: readonly TimelineClip[];
  selected?: TimelineClip;
  selectedIndex: number;
  selectedOverlay: string;
  setSelectedOverlay(id: string): void;
  setSelectedClip(id: string): void;
  shotName(id: string): string;
  frame: number;
  frameTick: number;
  mode: "video" | "stage";
  overlayStale: boolean;
  blockedSubtitles: boolean;
  blockedOverlay: boolean;
  programmePlayback: number;
  rendering: string;
  busy: boolean;
  handoff?: Extract<DesktopResponse, { kind: "handoff" }>;
  scrub(frame: number): void;
  locate(frame: number): void;
  pauseVideo(): void;
  pauseForAudition(): void;
  orderAt(target: number, from?: number): string[] | undefined;
  moveTo(target: number, from?: number, follow?: boolean): void;
  edit(edit: RevisionEdit, description: string): void;
  act?(request: DesktopRequest, description: string): Promise<void>;
  render(kind: "preview" | "export" | "handoff", autoplay?: boolean, format?: HandoffFormat): Promise<void>;
  importOverlay(kind: "reference" | "video"): void;
  importAudio(): void;
  subtitleExport(): void;
}

const participationLabels: Record<string, string> = {
  "native-mix": "原生混音",
  "clean-ambient": "纯环境声",
  replace: "独立替换",
  mute: "静音",
};

const audioRoleLabels: Record<string, string> = {
  dialogue: "对白",
  ambience: "环境",
  sfx: "音效",
  music: "配乐",
};

export function EditorTimelineAndDrawers(props: Props) {
  const { snapshot, plan, clips, selected, selectedIndex, frame, frameTick } = props;
  const duration = ticksToSeconds(plan.totalTicks);
  const cursorPct = plan.totalFrames ? ((frame + 0.5) / plan.totalFrames) * 100 : 0;
  const markers = useMemo(() => Array.from({ length: 6 }, (_, i) => (duration * i) / 5), [duration]);
  const overlayRecord = snapshot.production.episodeOverlays?.find((item) => item.episodeId === snapshot.production.activeEpisodeId);

  const dragged = useRef<DraggedClip | undefined>(undefined);
  const [dropMark, setDropMark] = useState<{ clipId: string; edge: DropEdge }>();
  const clearDrag = () => {
    dragged.current = undefined;
    setDropMark(undefined);
  };
  useLayoutEffect(() => {
    dragged.current = undefined;
    setDropMark(undefined);
  }, [snapshot.project.id, snapshot.revision, snapshot.production.activeEpisodeId]);

  const canDrag = !props.busy && !props.rendering && clips.length > 1;
  function beginDrag(event: DragEvent<HTMLButtonElement>, clipId: string) {
    if (!canDrag) {
      event.preventDefault();
      return;
    }
    props.pauseVideo();
    dragged.current = {
      clipId,
      projectId: snapshot.project.id,
      revision: snapshot.revision,
      episodeId: snapshot.production.activeEpisodeId,
      frame,
      selectedId: selected?.id,
    };
    event.dataTransfer.setData(CLIP_DRAG, clipId);
    event.dataTransfer.effectAllowed = "move";
  }

  function dropAt(event: DragEvent<HTMLButtonElement>, clipId: string) {
    const drag = dragged.current;
    if (!canDrag || !drag || drag.projectId !== snapshot.project.id || drag.revision !== snapshot.revision || drag.episodeId !== snapshot.production.activeEpisodeId) {
      return;
    }
    const from = clips.findIndex((clip) => clip.id === drag.clipId);
    const index = clips.findIndex((clip) => clip.id === clipId);
    if (from < 0 || index < 0) return;
    const bounds = event.currentTarget.getBoundingClientRect();
    const edge: DropEdge = event.clientX < bounds.left + bounds.width / 2 ? "before" : "after";
    const boundary = index + (edge === "after" ? 1 : 0);
    const target = boundary - (from < boundary ? 1 : 0);
    if (props.orderAt(target, from)) return { drag, from, target, edge };
  }

  function dragOver(event: DragEvent<HTMLButtonElement>, clipId: string) {
    const intent = dropAt(event, clipId);
    if (intent) {
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
      setDropMark((old) => (old?.clipId === clipId && old.edge === intent.edge ? old : { clipId, edge: intent.edge }));
    } else {
      event.dataTransfer.dropEffect = "none";
      setDropMark(undefined);
    }
  }

  function dropClip(event: DragEvent<HTMLButtonElement>, clipId: string) {
    const intent = dropAt(event, clipId);
    const own = intent && event.dataTransfer.getData(CLIP_DRAG) === intent.drag.clipId;
    clearDrag();
    if (!own || !intent) return;
    event.preventDefault();
    props.moveTo(intent.target, intent.from, intent.drag.frame === frame && intent.drag.selectedId === selected?.id);
  }

  return (
    <>
      <section className="panel timeline">
        <div className="row between wrap">
          <h2>时间线</h2>
          <small className="tabular">
            {plan.frameRate.num}/{plan.frameRate.den} FPS · {plan.width} × {plan.height} · 共 {plan.totalFrames} 帧
          </small>
        </div>
        <SequenceReview snapshot={snapshot} plan={plan} disabled={props.busy || Boolean(props.rendering)}
          show={(id, n) => {props.pauseVideo(); props.setSelectedClip(id); props.locate(n);}} />
        <div className="timeline-scale" aria-hidden="true">
          {markers.map((marker, i) => (
            <span key={i}>{marker.toFixed(2)}s</span>
          ))}
        </div>
        <input
          aria-label="主时间线播放头"
          className="playhead-range"
          type="range"
          min="0"
          max={Math.max(0, plan.totalFrames - 1)}
          value={frame}
          disabled={!plan.totalFrames || !!props.rendering}
          onChange={(event) => {
            props.pauseVideo();
            props.scrub(Number(event.target.value));
          }}
          onPointerUp={(event) => props.locate(Number(event.currentTarget.value))}
          onKeyUp={(event) => props.locate(Number(event.currentTarget.value))}
        />
        <div className="track-row">
          <span className="track-title">V1/A1</span>
          <div className="track" data-testid="timeline-clips">
            {clips.map((clip) => {
              const span = plan.videoSpans.find((item) => item.clipId === clip.id)!;
              return (
                <button
                  className={clip.id === selected?.id ? "clip selected" : "clip"}
                  key={clip.id}
                  aria-label={`时间线 ${props.shotName(clip.id)}`}
                  data-start-frame={span.outputStartFrame}
                  data-output-frames={span.outputFrames}
                  draggable={canDrag}
                  data-drop-edge={dropMark?.clipId === clip.id ? dropMark.edge : undefined}
                  onDragStart={(event) => beginDrag(event, clip.id)}
                  onDragOver={(event) => dragOver(event, clip.id)}
                  onDragLeave={(event) => {
                    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                      setDropMark((old) => (old?.clipId === clip.id ? undefined : old));
                    }
                  }}
                  onDrop={(event) => dropClip(event, clip.id)}
                  onDragEnd={clearDrag}
                  style={{ flexBasis: `${((span.timelineEndTick - span.timelineStartTick) / plan.totalTicks) * 100}%` }}
                  onClick={() => {
                    if (dragged.current) return;
                    props.setSelectedClip(clip.id);
                    if (!props.rendering) props.locate(span.outputStartFrame);
                  }}
                >
                  <strong>{props.shotName(clip.id)}</strong>
                  <small>
                    {ticksToSeconds(span.timelineEndTick - span.timelineStartTick).toFixed(2)}s ·{" "}
                    {clip.retime?.kind === "hold"
                      ? "定格"
                      : clip.retime?.kind === "speed"
                        ? `${clip.retime.num / clip.retime.den}×`
                        : participationLabels[clip.audio?.participation ?? "native-mix"] ?? "原生混音"}
                  </small>
                </button>
              );
            })}
            {!!clips.length && <i className="playhead" style={{ left: `${cursorPct}%` }} />}
            {!clips.length && <p className="hint" style={{ padding: "8px 12px" }}>镜头采用后自动生成主轨。</p>}
          </div>
        </div>
        {clips.length > 1 && <small className="hint">拖动主轨镜头到另一镜头的左半或右半，沿高亮边缘插入；原场次、素材和已锁采用版本不变。</small>}
        {overlayRecord && (
          <div className="track-row">
            <span className="track-title">V2{props.overlayStale ? " !" : ""}</span>
            <div className="track" data-testid="overlay-track">
              {overlayRecord.document.clips
                .filter((clip) => clip.timelineStartTick < plan.totalTicks)
                .map((clip) => (
                  <button
                    key={clip.id}
                    className={`clip overlay-clip ${props.selectedOverlay === clip.id ? "selected" : ""}`}
                    data-start-frame={clip.timelineStartTick / frameTick}
                    data-end-frame={clip.timelineEndTick / frameTick}
                    style={{
                      position: "absolute",
                      left: `${(clip.timelineStartTick / plan.totalTicks) * 100}%`,
                      width: `${(Math.max(0, Math.min(clip.timelineEndTick, plan.totalTicks) - clip.timelineStartTick) / plan.totalTicks) * 100}%`,
                    }}
                    onClick={() => {
                      props.setSelectedOverlay(clip.id);
                      if (!props.overlayStale && !props.rendering) props.locate(clip.timelineStartTick / frameTick);
                    }}
                  >
                    <strong>{snapshot.assets.find((asset) => asset.id === clip.assetId)?.name}</strong>
                  </button>
                ))}
              <i className="playhead" style={{ left: `${cursorPct}%` }} />
            </div>
          </div>
        )}
        {snapshot.timeline.tracks
          .filter((track) => track.kind === "audio")
          .map((track) => (
            <div className="track-row" key={track.id}>
              <span className="track-title">
                A·{audioRoleLabels[track.clips[0]?.audioRole ?? ""] ?? "音轨"}
                {track.muted && <small>静音</small>}
              </span>
              <div className="track" data-testid="audio-track">
                {track.clips.map((clip) => (
                  <button
                    key={clip.id}
                    className="clip audio-clip"
                    style={{
                      position: "absolute",
                      left: `${(clip.timelineStartTick / plan.totalTicks) * 100}%`,
                      width: `${((clip.sourceOutTick - clip.sourceInTick) / plan.totalTicks) * 100}%`,
                    }}
                    onClick={() => props.locate(Math.floor(clip.timelineStartTick / frameTick))}
                  >
                    <strong>{snapshot.assets.find((asset) => asset.id === clip.assetId)?.name}</strong>
                    {(track.muted || clip.muted) && <small>静音</small>}
                  </button>
                ))}
                <i className="playhead" style={{ left: `${cursorPct}%` }} />
              </div>
            </div>
          ))}
      </section>

      <div className="editor-drawers">
        <SubtitlePanel
          snapshot={snapshot}
          plan={plan}
          clip={selected}
          frameTick={frameTick}
          busy={props.busy}
          edit={props.edit}
          exportSrt={props.subtitleExport}
          act={props.act}
          programmePlayback={props.programmePlayback}
          onAuditionStart={props.pauseForAudition}
        />
        <AudioInspector
          snapshot={snapshot}
          clip={selected}
          frameTick={frameTick}
          frame={frame}
          busy={props.busy}
          edit={props.edit}
          importAudio={props.importAudio}
        />
        <OverlayPanel
          snapshot={snapshot}
          plan={plan}
          frame={frame}
          frameTick={frameTick}
          selectedId={props.selectedOverlay}
          select={props.setSelectedOverlay}
          edit={props.edit}
          busy={props.busy || !!props.rendering}
          importMedia={props.importOverlay}
          act={props.act}
        />
        <HandoffPanel
          plan={plan}
          snapshot={snapshot}
          blockedSubtitles={props.blockedSubtitles}
          blockedOverlay={props.blockedOverlay}
          overlayStale={props.overlayStale}
          busy={props.busy || !!props.rendering}
          receipt={props.handoff}
          onExport={(format) => void props.render("handoff", false, format)}
        />
        {props.mode === "stage" && <StageGuidePanel snapshot={snapshot} plan={plan} frame={frame} busy={props.busy || !!props.rendering} />}
        {selected?.takeId &&
          !isRetimed(selected.retime) &&
          !isRetimed(clips[selectedIndex + 1]?.retime) &&
          !clips[selectedIndex + 1]?.transitionIn &&
          clips[selectedIndex + 1]?.takeId &&
          (selected.shotId ?? selected.id) !== (clips[selectedIndex + 1]!.shotId ?? clips[selectedIndex + 1]!.id) && (
            <section className="panel">
              <ObservationPanel
                snapshot={snapshot}
                busy={props.busy || !!props.rendering}
                choices={[
                  {
                    label: "观察当前镜头至下一镜接缝",
                    selection: { purpose: "seam", previousClipId: selected.id, nextClipId: clips[selectedIndex + 1]!.id },
                  },
                ]}
              />
            </section>
          )}
        <PortableDelivery snapshot={snapshot} plan={plan} busy={props.busy || !!props.rendering} />
        <ObservationHistory snapshot={snapshot} edit={props.edit} />
      </div>
    </>
  );
}
