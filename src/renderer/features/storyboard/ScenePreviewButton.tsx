import { useMemo, useState } from "react";
import { Play, X } from "lucide-react";
import { evaluateShotSpeechStatus, isSvgPlaceholderPath } from "@shared/media-selection";
import type { EpisodePreviewTimeline } from "@shared/preview-timeline";
import { evaluateEpisodeScriptSyncStatus } from "@shared/script-sync";
import type { ProjectWorkspace, Shot } from "@shared/types/domain";
import { ModalShell } from "../../components/ui/OverlayShell";
import { TimelinePreviewFrame } from "../editor/TimelinePreviewFrame";
import { useFinalizedPreviewTimeline } from "../editor/useFinalizedPreviewTimeline";
import { useTimelinePlayback, type TimelineSegment } from "../editor/useTimelinePlayback";

type Selection = { workspace: ProjectWorkspace; shot: Shot };

/** Replay the selected contiguous run. Returning to a location later is not a continuous cut.
 * Keep the planner's trim, speech extension and overlap; don't import the next scene's dissolve
 * or whole-episode subtitle track. The rehearsal displays each shot's own lines instead. */
export function sliceScenePreview(timeline: EpisodePreviewTimeline, shots: Shot[], shot: Shot): EpisodePreviewTimeline | null {
  if (timeline.episodeId !== shot.episodeId) return null;
  const sameScene = new Set(shots.filter((s) => s.episodeId === shot.episodeId && s.sceneId === shot.sceneId).map((s) => s.id));
  const center = timeline.windows.findIndex((w) => w.shotId === shot.id);
  if (center < 0 || !sameScene.has(shot.id)) return null;
  let first = center, last = center;
  while (first > 0 && sameScene.has(timeline.windows[first - 1]!.shotId)) first--;
  while (last < timeline.windows.length - 1 && sameScene.has(timeline.windows[last + 1]!.shotId)) last++;
  const local = (sec: number) => Number((sec - timeline.windows[first]!.startSec).toFixed(3));
  const windows = timeline.windows.slice(first, last + 1).map((w, index) => ({
    ...w, index, startSec: local(w.startSec), endSec: local(w.endSec),
    outgoingTransition: first + index === last ? null : w.outgoingTransition,
  }));
  return { ...timeline, windows, totalDurationSec: windows.at(-1)!.endSec, cues: [] };
}

function previewLabel(workspace: ProjectWorkspace, seg: TimelineSegment) {
  const visual = workspace.takes.find((t) => t.id === seg.visualTakeId);
  const { shot } = seg;
  const pending = visual && ![shot.selectedVideoTakeId, shot.selectedImageTakeId].includes(visual.id);
  const picture = seg.visualIssue ? "素材异常" : !visual ? "文字卡" : isSvgPlaceholderPath(visual.mediaPath) ? "临时画板"
    : (pending ? "候选" : "") + (visual.kind === "video" ? "视频" : "图片");
  const status = evaluateShotSpeechStatus(shot, workspace.takes, workspace.assets);
  const sound = status.state === "missing" ? "未配独立人声" : status.label;
  return picture + " · " + sound;
}

export function ScenePlayer({ workspace, timeline, episode }: { workspace: ProjectWorkspace; timeline: EpisodePreviewTimeline; episode?: boolean }) {
  const player = useTimelinePlayback(workspace.shots, timeline);
  const [mediaError, setMediaError] = useState(false);
  const seg = player.activeSegment;
  const label = useMemo(() => seg ? previewLabel(workspace, seg) : "", [workspace, seg]);
  if (!seg) return <p>{episode ? "本集" : "本场"}暂无可预演的镜头。</p>;
  const { shot } = seg;
  const dialogue = shot.dialogue.trim();
  const subtitle = shot.subtitle.trim();
  return (
    <>
      <div className="flex items-center justify-between gap-3 text-xs text-[var(--text-secondary)]">
        <span className="truncate">{seg.index + 1}/{player.segments.length} · {shot.title} · {shot.scale} · {shot.cameraMove}</span>
        <span className="shrink-0" data-testid="scene-preview-source">{label}</span>
      </div>
      <div className="flex justify-center items-center rounded-lg bg-black overflow-hidden"
        onErrorCapture={() => setMediaError(true)}>
        <div className="relative overflow-hidden flex justify-center items-center text-white"
          style={{ aspectRatio: workspace.project.aspectRatio === "9:16" ? "9/16" : "16/9", height: "min(50vh, 48vw, 450px)" }}>
          <TimelinePreviewFrame workspace={workspace} playback={player}
            fallback={<div className="px-5 text-center text-sm leading-relaxed line-clamp-6" title={shot.visualPrompt}>
              {seg.visualIssue ? "画面不可用 · " : "文字预演 · "}{shot.visualPrompt.trim() || shot.title}
            </div>} />
        </div>
      </div>
      <div className="text-center text-sm min-h-10 break-words">
        <div className="line-clamp-2" title={dialogue}>
          {dialogue ? (shot.speaker.trim() ? shot.speaker + "：" : "") + dialogue : "（无台词）"}
        </div>
        {!dialogue && subtitle && (
          <div className="line-clamp-1 text-xs text-[var(--text-secondary)]" title={subtitle}>字幕：{subtitle}</div>
        )}
      </div>
      <div className="flex items-center gap-3">
        <button type="button" data-testid="scene-preview-play" onClick={player.togglePlay}
          className="aivora-pressable py-1.5 w-16 text-xs rounded-md bg-[var(--accent-primary)] text-white cursor-pointer">
          {player.playing ? "暂停" : player.playheadSec >= player.totalSec ? "重播" : "播放"}
        </button>
        <input type="range" aria-label={episode ? "本集进度" : "本场进度"} className="flex-1 accent-[var(--accent-primary)] min-w-0"
          min={0} max={player.totalSec} step="any" value={player.playheadSec}
          onChange={(e) => player.seekToTime(Number(e.currentTarget.value), "instant")} />
        <span className="tabular-nums text-xs">{player.playheadSec.toFixed(1)} / {player.totalSec.toFixed(1)} 秒</span>
      </div>
      {mediaError && <p role="alert" className="text-xs text-[var(--accent-amber-text)]">{episode ? "本集" : "本场"}有素材无法播放，请检查画面和声音文件。</p>}
    </>
  );
}

function ScenePreview({ workspace, shot }: Selection) {
  const plan = useFinalizedPreviewTimeline(workspace, shot.episodeId);
  const timeline = useMemo(() => plan.synced && plan.timeline ? sliceScenePreview(plan.timeline, workspace.shots, shot) : null,
    [plan.synced, plan.timeline, workspace.shots, shot]);
  if (plan.error) return <p role="alert">{plan.error} <button type="button" className="underline" onClick={plan.retry}>重试预演</button></p>;
  if (!timeline) return <p role="status">{plan.synced ? "找不到当前镜头，请重新选择。" : "正在同步画面与配音…"}</p>;
  return (
    <>
      <p className="text-xs text-[var(--text-secondary)]">
        {evaluateEpisodeScriptSyncStatus(workspace, shot.episodeId).isStale && "剧本已改，当前为旧分镜。"}
        仅预演本段镜头和已有声音，不合成配音，不含配乐和后期音效。
      </p>
      <ScenePlayer key={timeline.snapshotKey + shot.id} workspace={workspace} timeline={timeline} />
    </>
  );
}

export function ScenePreviewButton({ workspace, shot, pauseClip }: Selection & { pauseClip: () => void }) {
  const [open, setOpen] = useState(false);
  const scene = workspace.scenes.find((s) => s.id === shot.sceneId && s.episodeId === shot.episodeId);
  return (
    <>
      <button type="button" data-testid="btn-preview-scene" onClick={() => { pauseClip(); setOpen(true); }}
        className="aivora-pressable h-7 px-2 rounded-md bg-[var(--accent-primary-soft)] text-[var(--accent-primary-text)] text-[11px] inline-flex items-center gap-1 cursor-pointer"
        title="从本场第一镜开始预演，不消耗额度">
        <Play className="w-3 h-3" />本场预演
      </button>
      <ModalShell open={open} ariaLabel="本场预演" testId="scene-preview" onClose={() => setOpen(false)}
        maxWidthClass="max-w-[840px]" className="bg-[var(--bg-surface)] text-[var(--text-primary)]">
        <div className="flex flex-col gap-3 p-4 whitespace-normal">
          <div className="flex gap-4 items-center justify-between">
            <h2 className="truncate font-semibold">本场预演{scene && " · " + scene.title}</h2>
            <button type="button" aria-label="关闭预演" className="cursor-pointer" onClick={() => setOpen(false)}><X className="w-4 h-4" /></button>
          </div>
          {open && <ScenePreview workspace={workspace} shot={shot} />}
        </div>
      </ModalShell>
    </>
  );
}
