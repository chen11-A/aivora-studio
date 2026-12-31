import { Box, Download, Film, Pause, Play, SkipBack, SkipForward } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { DesktopRequest, DesktopResponse, HandoffFormat, RevisionEdit, Snapshot } from "../app/contracts";
import { currentDirectorProposal } from "../film";
import { overlayTimelineBasis } from "../overlay/domain";
import { compileSubtitles } from "../subtitles";
import { mapVideoFrame, ticksToSeconds, type RenderPlan, type TimelineDocument } from "../timeline";
import { ClipInspectorAside } from "./ClipInspectorAside";
import { EditorWindow } from "./EditorWindow";
import { EditorTimelineAndDrawers } from "./EditorTimeline";
import { playbackFrame, playbackStartSeconds } from "./playback-clock";
import { StageView } from "./StageView";
import { formatTimecode, parseTimecode } from "./timecode";

type Clip = TimelineDocument["tracks"][number]["clips"][number];
/** View-local intent, never serialized into a project or provider request. */
export type ReorderFocus = { clipId: string; offsetFrame: number; refreshPreview: boolean };

type Props = {
  snapshot: Snapshot;
  clips: readonly Clip[];
  plan: RenderPlan;
  shotName(id: string): string;
  selectedClip: string;
  setSelectedClip(id: string): void;
  importOverlay(kind: "reference" | "video"): void;
  normalizeAudio: boolean;
  setNormalizeAudio(value: boolean): void;
  subtitleExport(): void;
  frame: number;
  setFrame(frame: number): void;
  scrub(frame: number): void;
  seek(frame: number): Promise<void>;
  preview?: { url: string; frame?: number; startFrame?: number; autoplay?: boolean; session?: number };
  rendering: string;
  edit(edit: RevisionEdit, description: string, reorderFocus?: ReorderFocus): void;
  act?(request: DesktopRequest, description: string): Promise<void>;
  render(kind: "preview" | "export" | "handoff", autoplay?: boolean, format?: HandoffFormat): Promise<void>;
  cancel(): void;
  busy: boolean;
  frameTick: number;
  quality?: Extract<DesktopResponse, { kind: "export" }>;
  importAudio(): void;
  handoff?: Extract<DesktopResponse, { kind: "handoff" }>;
};

export function Editor(props: Props) {
  const { clips, plan, snapshot, frameTick, frame, setFrame } = props;
  const [selectedOverlay, setSelectedOverlay] = useState("");
  const overlayRecord = snapshot.production.episodeOverlays?.find((item) => item.episodeId === snapshot.production.activeEpisodeId);
  const overlayStale = !!overlayRecord && overlayRecord.timelineBasis !== overlayTimelineBasis(plan);
  const [mode, setMode] = useState<"video" | "stage">("video");
  const [timeDraft, setTimeDraft] = useState<string>();
  const timeInput = useRef<HTMLInputElement>(null);
  const locateButton = useRef<HTMLButtonElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const [playing, setPlaying] = useState(false);
  const [programmePlayback, setProgrammePlayback] = useState(0);
  const pauseForAudition = () => {
    video.current?.pause();
    setPlaying(false);
  };
  const [playError, setPlayError] = useState("");
  const pendingFrame = useRef<number | null>(null);
  const initialReady = useRef(false);
  const [playerReady, setPlayerReady] = useState(false);

  const mapping = mapVideoFrame(plan, frame);
  const selected = clips.find((clip) => clip.id === mapping?.span.clipId) ?? clips.find((clip) => clip.id === props.selectedClip) ?? clips[0];
  const locate = (next: number) => {
    video.current?.pause();
    if (mode === "stage") props.scrub(next);
    else void props.seek(next);
  };
  function resetTimecode() {
    timeInput.current?.setCustomValidity("");
    setTimeDraft(undefined);
  }
  function seekTimecode() {
    if (!plan.totalFrames || props.rendering) return;
    const next = timeDraft === undefined ? frame : parseTimecode(timeDraft, plan.frameRate, plan.totalFrames);
    if (next === null) {
      timeInput.current?.focus();
      timeInput.current?.setCustomValidity("请输入片内有效时间码，格式为 时:分:秒:帧");
      timeInput.current?.reportValidity();
      return;
    }
    resetTimecode();
    locate(next);
  }
  const movie = mode === "video" && props.preview?.frame === undefined ? props.preview : undefined;

  function startPlayer(element: HTMLVideoElement) {
    setProgrammePlayback((current) => current + 1);
    void element.play().catch((error) => {
      if (video.current === element) setPlayError(`无法播放：${String(error)}`);
    });
  }

  function togglePlay() {
    if (!plan.totalFrames || !!props.rendering || overlayStale || (!!movie && !playerReady)) return;
    if (!video.current) {
      void props.render("preview", true);
      return;
    }
    if (video.current.paused) {
      if (video.current.ended) video.current.currentTime = 0;
      startPlayer(video.current);
    } else {
      video.current.pause();
    }
  }

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (!target || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName) || target.isContentEditable) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.code === "Space" && mode === "video") {
        e.preventDefault();
        togglePlay();
      } else if (e.key === "k" || e.key === "K") {
        video.current?.pause();
      } else if ((e.key === "ArrowLeft" || e.key === "j" || e.key === "J") && plan.totalFrames > 0 && !props.rendering) {
        e.preventDefault();
        locate(Math.max(0, frame - (e.key === "j" || e.key === "J" ? 5 : 1)));
      } else if ((e.key === "ArrowRight" || e.key === "l" || e.key === "L") && plan.totalFrames > 0 && !props.rendering) {
        e.preventDefault();
        locate(Math.min(plan.totalFrames - 1, frame + (e.key === "l" || e.key === "L" ? 5 : 1)));
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const frameRateNum = plan.frameRate.num;
  const frameRateDen = plan.frameRate.den;
  useLayoutEffect(() => {
    const element = video.current;
    setPlaying(false);
    setPlayError("");
    setPlayerReady(false);
    initialReady.current = false;
    if (!element || !movie) return;
    let stopped = false;
    let callback = 0;
    const rate = { num: frameRateNum, den: frameRateDen };
    pendingFrame.current = movie.startFrame ?? 0;
    const onFrame = (_now: number, metadata: VideoFrameCallbackMetadata) => {
      if (stopped || video.current !== element) return;
      const presented = playbackFrame(metadata.mediaTime, rate, plan.totalFrames, pendingFrame.current, initialReady.current);
      if (presented !== null) {
        pendingFrame.current = null;
        setFrame(presented);
      }
      callback = element.requestVideoFrameCallback(onFrame);
    };
    callback = element.requestVideoFrameCallback(onFrame);
    return () => {
      stopped = true;
      element.pause();
      element.cancelVideoFrameCallback(callback);
    };
  }, [movie, plan.totalFrames, frameRateNum, frameRateDen, setFrame]);

  function preparePlayer(element: HTMLVideoElement) {
    if (!movie || video.current !== element) return;
    const target = movie.startFrame ?? 0;
    const seconds = playbackStartSeconds(target, plan.frameRate);
    if (target !== 0) element.currentTime = seconds;
    else {
      initialReady.current = true;
      setPlayerReady(true);
      if (movie.autoplay) startPlayer(element);
    }
  }

  const duration = ticksToSeconds(plan.totalTicks);
  const selectedIndex = clips.findIndex((clip) => clip.id === selected?.id);
  const subtitleDoc = snapshot.production.subtitleDocuments.find((item) => item.episodeId === snapshot.production.activeEpisodeId)?.document;
  const subtitlePlan = subtitleDoc ? compileSubtitles(subtitleDoc, plan) : undefined;
  const subtitleIssues = subtitlePlan?.issues ?? [];
  const adoptedPlan = currentDirectorProposal(snapshot.film);
  const episodeShots =
    adoptedPlan?.shots.filter((shot) => snapshot.scenes.find((scene) => scene.id === shot.sceneId)?.episodeId === snapshot.production.activeEpisodeId) ?? [];
  const coveredShots = episodeShots.filter((shot) => clips.some((clip) => (clip.shotId ?? clip.id) === shot.id)).length;
  const historicalClips = adoptedPlan ? clips.some((clip) => !episodeShots.some((shot) => shot.id === (clip.shotId ?? clip.id))) : false;
  const draftWarning =
    adoptedPlan && (coveredShots < episodeShots.length || historicalClips)
      ? `当前剪辑已采用 ${coveredShots}/${episodeShots.length} 个计划镜头${historicalClips ? "，含旧计划视频" : ""}。导出仅包含当前时间线，不代表完整成片。`
      : snapshot.film.adoptedProposalId && !adoptedPlan
        ? "当前剧本已修改，旧剪辑仍可预览和导出，但不是当前剧本的完整成片。"
        : undefined;

  function orderAt(target: number, from = selectedIndex): string[] | undefined {
    if (from < 0 || !Number.isSafeInteger(target) || target < 0 || target >= clips.length || target === from) return;
    const ids = clips.map((clip) => clip.id);
    const [id] = ids.splice(from, 1);
    ids.splice(target, 0, id!);
    if (plan.transitions.every((item) => ids.indexOf(item.rightClipId) === ids.indexOf(item.leftClipId) + 1)) return ids;
  }

  function moveTo(target: number, from = selectedIndex, follow = true) {
    const ids = orderAt(target, from);
    const span = plan.videoSpans.find((item) => item.clipId === clips[from]?.id);
    if (!ids || !span || props.busy) return;
    video.current?.pause();
    props.edit(
      { type: "reorder", clipIds: ids },
      "调整镜头顺序",
      follow
        ? {
            clipId: span.clipId,
            offsetFrame: from === selectedIndex ? Math.max(0, Math.min(frame - span.outputStartFrame, span.outputFrames - 1)) : 0,
            refreshPreview: mode === "video" && !props.rendering,
          }
        : undefined,
    );
  }

  return (
    <section className="editor stage-content">
      <div className="stage-head">
        <div>
          <p className="eyebrow">04 / EDIT &amp; DELIVERY</p>
          <h1>
            剪辑 <span className="subtle">· 整集与交付</span>
          </h1>
          <p>精确帧预览、3D 机位同步、多轨音画裁切与自包含多格式交付（快捷键：Space 播放 / J·K·L 穿梭 / ←·→ 逐帧）。</p>
        </div>
        <div className="row wrap">
          <button
            disabled={!!props.rendering || !plan.totalFrames || overlayStale}
            onClick={() => {
              video.current?.pause();
              setMode("video");
              void props.render("preview");
            }}
          >
            <Play size={14} strokeWidth={1.75} aria-hidden="true" />预览整集
          </button>
          <label className="row">
            <input type="checkbox" aria-label="导出统一响度" checked={props.normalizeAudio} onChange={(e) => props.setNormalizeAudio(e.target.checked)} />
            响度统一 -16 LUFS
          </label>
          <button className="primary" disabled={!!props.rendering || !plan.totalFrames || overlayStale} onClick={() => void props.render("export")}>
            <Download size={14} strokeWidth={1.75} aria-hidden="true" />导出 MP4
          </button>
          {props.rendering && <button onClick={props.cancel}>取消渲染</button>}
        </div>
      </div>

      {!!subtitleIssues.length && <p className="alert-banner" role="alert">字幕有 {subtitleIssues.length} 项待复核问题；请打开字幕面板。失效素材的旧字幕不会被烧录。</p>}
      {overlayStale && <p className="alert-banner" role="alert">V2 叠加记录待重新绑定：实际画面预览和导出已阻止，请在时间线下方 V2 面板处理。</p>}
      {draftWarning && <p className="alert-banner" role="alert">{draftWarning}</p>}

      {props.quality && (
        <details className="panel qc-panel" data-testid="qc-report">
          <summary>
            导出技术 QC · 修订 {props.quality.revision}
            {props.quality.revision === snapshot.revision ? "" : "（历史结果）"}
          </summary>
          <p className="hint">实际导出文件：{props.quality.path}。技术检测不代表创作、口型或表演通过。</p>
          {props.quality.qcError ? (
            <p role="alert">QC 未完成：{props.quality.qcError}</p>
          ) : props.quality.qc ? (
            <>
              {props.quality.loudness && (
                <p className="tabular" data-testid="loudness-result">
                  响度处理：{props.quality.loudness.status === "normalized" ? "实测已处理" : "静音保留"} · AAC 实测{" "}
                  {props.quality.loudness.delivery.integratedLufs ?? "未测得"} LUFS · {props.quality.loudness.withinTargets ? "目标范围内" : "超出目标范围"}
                </p>
              )}
              <p>技术结果：{({ pass: "技术检测通过", warning: "有警告", fail: "技术检测未通过" })[props.quality.qc.technicalStatus]} · 创作未审查</p>
              <p className="tabular">综合响度 {props.quality.qc.loudness.integratedLufs ?? "未测得"} LUFS / 真峰 {props.quality.qc.loudness.truePeakDbtp ?? "未测得"} dBTP</p>
              {props.quality.qc.issues.map((issue, index) => <p key={index}>{issue.message}</p>)}
              <pre>{JSON.stringify(props.quality.qc, null, 2)}</pre>
            </>
          ) : (
            <p>QC 尚未验证</p>
          )}
        </details>
      )}

      <div className="edit-top">
        <section className="panel monitor">
          <div className="row monitor-tabs">
            <button aria-label="实际视频" aria-pressed={mode === "video"} onClick={() => { setMode("video"); void props.seek(frame); }}>
              <Film size={14} strokeWidth={1.75} aria-hidden="true" />实际视频
            </button>
            <button aria-label="3D 代理" aria-pressed={mode === "stage"} onClick={() => { video.current?.pause(); setPlaying(false); props.scrub(frame); setMode("stage"); }}>
              <Box size={14} strokeWidth={1.75} aria-hidden="true" />3D 代理
            </button>
          </div>
          <div className="viewer">
            {mode === "stage" ? (
              <StageView snapshot={snapshot} plan={plan} frame={frame} edit={props.edit} busy={props.busy} />
            ) : props.preview ? (
              props.preview.frame !== undefined ? (
                <img data-frame={props.preview.frame} src={props.preview.url} alt="实际解码预览帧" />
              ) : (
                <video
                  key={props.preview.session}
                  ref={video}
                  preload="auto"
                  src={props.preview.url}
                  aria-label="整集真实视频预览"
                  onLoadedMetadata={(e) => preparePlayer(e.currentTarget)}
                  onSeeked={(e) => {
                    if (video.current !== e.currentTarget) return;
                    initialReady.current = true;
                    setPlayerReady(true);
                    if (movie?.autoplay && e.currentTarget.paused) startPlayer(e.currentTarget);
                  }}
                  onPlay={() => setPlaying(true)}
                  onPause={() => setPlaying(false)}
                  onEnded={() => setPlaying(false)}
                  onError={() => setPlayError("整集预览读取失败，请重新打开工程再生成预览。")}
                />
              )
            ) : (
              <div className="monitor-empty">
                <Film size={22} strokeWidth={1.75} aria-hidden="true" />
                <strong>{plan.totalFrames ? "选择时间位置或生成整集预览" : "尚未采用视频镜头"}</strong>
                <small>点击下方轨道或定位帧查看实际解码画面；绝不使用占位静态图冒充成片。</small>
              </div>
            )}
          </div>
          <div className="transport">
            <span className="timecode">
              <input
                aria-label="主时间码（非丢帧）"
                ref={timeInput}
                value={timeDraft ?? formatTimecode(frame, plan.frameRate)}
                onChange={(e) => { e.target.setCustomValidity(""); setTimeDraft(e.target.value); }}
                onBlur={(e) => { if (e.relatedTarget !== locateButton.current) resetTimecode(); }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.nativeEvent.isComposing) seekTimecode();
                  if (e.key === "Escape") resetTimecode();
                }}
              />
              <small className="tabular">/ {duration.toFixed(3)} s</small>
            </span>
            <div className="row">
              <button aria-label="前一帧" disabled={!plan.totalFrames || !!props.rendering || frame === 0} onClick={() => locate(frame - 1)}>
                <SkipBack size={14} strokeWidth={1.75} aria-hidden="true" />
              </button>
              <button aria-label="定位预览帧" ref={locateButton} disabled={!plan.totalFrames || !!props.rendering}
                onMouseDown={(e) => { if (document.activeElement === timeInput.current) e.preventDefault(); }}
                onBlur={(e) => { if (e.relatedTarget !== timeInput.current) resetTimecode(); }}
                onClick={seekTimecode}>定位帧</button>
              <button aria-label="后一帧" disabled={!plan.totalFrames || !!props.rendering || frame >= plan.totalFrames - 1} onClick={() => locate(frame + 1)}>
                <SkipForward size={14} strokeWidth={1.75} aria-hidden="true" />
              </button>
            </div>
            {mode === "video" && (
              <button aria-label={playing ? "暂停" : "播放"} disabled={!plan.totalFrames || !!props.rendering || overlayStale || (!!movie && !playerReady)} onClick={togglePlay}>
                {playing ? <Pause size={14} strokeWidth={1.75} aria-hidden="true" /> : <Play size={14} strokeWidth={1.75} aria-hidden="true" />}
                {playing ? "暂停" : "播放"}
              </button>
            )}
            <span className="tabular" data-testid="current-frame" data-frame={frame} data-source-tick={mapping?.sourceTick}>
              {plan.totalFrames ? frame + 1 : 0} / {plan.totalFrames} 帧
            </span>
          </div>
          {playError && <p role="alert">{playError}</p>}
          {mapping && mapping.contributors.length > 1 && (
            <div className="transition-samples" data-testid="transition-samples">
              {mapping.contributors.map((item, index) => (
                <span key={item.span.clipId} data-source-tick={item.sourceTick} data-weight-num={item.weightNumerator} data-weight-den={item.weightDenominator}>
                  {index === 0 ? "A" : "B（预滚画面）"} · {ticksToSeconds(item.sourceTick).toFixed(3)}s · {((100 * item.weightNumerator) / item.weightDenominator).toFixed(1)}%
                </span>
              ))}
            </div>
          )}
        </section>

        <ClipInspectorAside
          mode={mode}
          snapshot={snapshot}
          plan={plan}
          clips={clips}
          selected={selected}
          selectedIndex={selectedIndex}
          frame={frame}
          frameTick={frameTick}
          busy={props.busy}
          rendering={props.rendering}
          shotName={props.shotName}
          orderAt={orderAt}
          moveTo={moveTo}
          edit={props.edit}
        />
      </div>

      {mapping&&<EditorWindow key={JSON.stringify([snapshot.project.id,snapshot.revision,mapping.span.clipId])}
        snapshot={snapshot} frame={frame} span={mapping.span} disabled={props.busy||!!props.rendering||playing} edit={props.edit}/>}
      <EditorTimelineAndDrawers
        snapshot={snapshot}
        plan={plan}
        clips={clips}
        selected={selected}
        selectedIndex={selectedIndex}
        selectedOverlay={selectedOverlay}
        setSelectedOverlay={setSelectedOverlay}
        setSelectedClip={props.setSelectedClip}
        shotName={props.shotName}
        frame={frame}
        frameTick={frameTick}
        mode={mode}
        overlayStale={overlayStale}
        blockedSubtitles={!!subtitlePlan?.cues.length || subtitleIssues.some((issue) => issue.severity === "error")}
        blockedOverlay={overlayStale || !!overlayRecord?.document.clips.length}
        programmePlayback={programmePlayback}
        rendering={props.rendering}
        busy={props.busy}
        handoff={props.handoff}
        scrub={props.scrub}
        locate={locate}
        pauseVideo={() => video.current?.pause()}
        pauseForAudition={pauseForAudition}
        orderAt={orderAt}
        moveTo={moveTo}
        edit={props.edit}
        act={props.act}
        render={props.render}
        importOverlay={props.importOverlay}
        importAudio={props.importAudio}
        subtitleExport={props.subtitleExport}
      />
    </section>
  );
}
