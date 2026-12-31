import { FolderOutput } from "lucide-react";
import { useMemo } from "react";
import type { DesktopRequest, DesktopResponse, RevisionEdit, Snapshot } from "../app/contracts";
import type { NleHandoffFormat } from "../delivery";
import { isRetimed, ticksToSeconds, type RenderPlan, type TimelineClip } from "../timeline";
import { AudioInspector } from "./AudioInspector";
import { ObservationHistory, ObservationPanel } from "./ObservationPanel";
import { OverlayPanel } from "./OverlayPanel";
import { PortableDelivery } from "./PortableDelivery";
import { StageGuidePanel } from "./StageGuidePanel";
import { SubtitlePanel } from "./SubtitlePanel";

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
  rendering: string;
  busy: boolean;
  handoffFormat: NleHandoffFormat;
  setHandoffFormat(fmt: NleHandoffFormat): void;
  handoff?: Extract<DesktopResponse, { kind: "handoff" }>;
  scrub(frame: number): void;
  locate(frame: number): void;
  pauseVideo(): void;
  edit(edit: RevisionEdit, description: string): void;
  act(request: DesktopRequest, description: string): Promise<void>;
  render(kind: "preview" | "export" | "handoff", autoplay?: boolean, handoffFormat?: NleHandoffFormat): Promise<void>;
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

  return (
    <>
      <section className="panel timeline">
        <div className="row between wrap">
          <h2>时间线</h2>
          <small className="tabular">
            {plan.frameRate.num}/{plan.frameRate.den} FPS · {plan.width} × {plan.height} · 共 {plan.totalFrames} 帧
          </small>
        </div>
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
                  style={{ flexBasis: `${((span.timelineEndTick - span.timelineStartTick) / plan.totalTicks) * 100}%` }}
                  onClick={() => {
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
              <span className="track-title">A·{audioRoleLabels[track.clips[0]?.audioRole ?? ""] ?? "音轨"}</span>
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
        <details className="panel qc-panel">
          <summary>可编辑交付（OTIO）</summary>
          <p className="hint">
            支持导出 OTIO、FCPXML 1.10、Premiere XML 与剪映本地草稿（全相对路径自包含媒体包）。含叠化、变速、混音、V2 或字幕时自动执行本地确定性预烘焙并归档原始素材，绝不静默丢弃效果。商业剪辑客户端实机导入尚未在 CI 中测试。
          </p>
          <div className="row wrap">
            <select aria-label="NLE 交接格式" value={props.handoffFormat} onChange={(e) => props.setHandoffFormat(e.target.value as NleHandoffFormat)}>
              <option value="all">全部格式（OTIO + FCPXML + Premiere + 剪映）</option>
              <option value="otio">OpenTimelineIO (.otio)</option>
              <option value="fcpxml">Final Cut / DaVinci (.fcpxml)</option>
              <option value="premiere">Premiere Pro (.premiere.xml)</option>
              <option value="jianying">剪映专业版 (draft_content.json)</option>
            </select>
            <button disabled={!!props.rendering || !plan.totalFrames || props.overlayStale} onClick={() => void props.render("handoff", false, props.handoffFormat)}>
              <FolderOutput size={14} strokeWidth={1.75} aria-hidden="true" /> 导出可编辑素材包
            </button>
          </div>
          {props.handoff && (
            <p className="tabular" data-testid="handoff-result">
              修订 {props.handoff.revision} · {props.handoff.result.mediaCount} 个主轨素材
              {props.handoff.result.baked ? ` · 已本地预烘焙（${props.handoff.result.bakedEffects?.join("、")}）` : " · 原片硬切直出"} ·{" "}
              {props.handoff.result.directory} · 客户端未验证
            </p>
          )}
        </details>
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
