import { useId, useState, type RefObject } from "react";
import { ChevronDown, Image as ImageIcon, X } from "lucide-react";
import { isSvgPlaceholderPath, isVideoMediaPath, resolveShotTrimWindow } from "@shared/media-selection";
import { liveRhythmSrc } from "@shared/rhythm-cards";
import type { Shot, Take } from "@shared/types/domain";
import { useStudioStore } from "../../store/useStudioStore";
import { TitleShotButton } from "./TitleShotButton";
import { RhythmCardsButton } from "./RhythmCardsButton";
import { ShotStillPreview, type StillTrial } from "./ShotStillPreview";
import { shotLocalOptions } from "./shot-local-options";
import { TrimmedShotVideo } from "./TrimmedShotVideo";

const action = "aivora-pressable inline-flex items-center justify-center gap-1 px-2 py-1 text-[11px] font-medium rounded-md bg-[var(--bg-inset)] text-[var(--text-primary)] hover:text-[var(--accent-primary-text)] hover:bg-[var(--bg-hover)] cursor-pointer disabled:opacity-50 disabled:cursor-default whitespace-nowrap";
const accent = "aivora-pressable inline-flex items-center justify-center gap-1 px-2 py-1 text-[11px] rounded-md bg-[var(--accent-primary-soft)] text-[var(--accent-primary-text)] cursor-pointer whitespace-nowrap";

type Props = {
  shot: Shot;
  takes: Take[];
  activeTake: Take | null;
  resolveSrc: (path?: string | null) => string | null;
  portrait: boolean;
  dragging: boolean;
  videoRef: RefObject<HTMLVideoElement | null>;
  speechSrc: string | null;
  preservedAudioSrc: string | null;
  onImport: (kind: "image" | "video") => void;
  onReviewFlow: () => void;
};

export function ShotLocalOptions(props: Props) {
  const { shot, takes, activeTake, resolveSrc, portrait, dragging, videoRef } = props;
  const center = useStudioStore((s) => s.modelCenter);
  const openCenter = useStudioStore((s) => s.setModelCenterOpen);
  const saveFailed = useStudioStore((s) => s.saveState === "error");
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const [trial, setTrial] = useState<StillTrial | null>(null);
  const [showEdit, setShowEdit] = useState(false);
  const { capabilities, image, raster, card, canAddCard } = shotLocalOptions(center, shot, takes);
  const trialImage = trial ? raster.find((t) => t.id === trial.id) : null;
  const usePlan = shot.videoPlanMode === "still_motion" && !showEdit;
  // Still trials never reuse a video or write into selected*TakeId.
  const visible = trial ? trialImage : usePlan ? image ?? card : activeTake;
  const liveCard = liveRhythmSrc(shot, visible, portrait ? "9:16" : "16:9");
  const src = liveCard ?? resolveSrc(visible?.mediaPath);
  const video = visible?.kind === "video" && isVideoMediaPath(visible.mediaPath);
  const adopted = activeTake && (activeTake.id === shot.selectedVideoTakeId || activeTake.id === shot.selectedImageTakeId);
  const placeholder = isSvgPlaceholderPath(visible?.mediaPath);
  const current = activeTake ? (adopted ? "采用" : "候选") + " V" + activeTake.versionNumber : "未选版";
  const missing = capabilities.filter((c) => !c.available);
  const unavailable = missing.map((c) => c.cap === "image" ? "生图" : "视频生成").join("、");
  const status = trial ? (trialImage ? "预演" + trial.move + " V" + trialImage.versionNumber + " · " + current : "预演图片已失效")
    : placeholder ? "临时图卡 · 仅供试片" + (activeTake?.kind === "video" ? " · " + current : "")
    : usePlan ? (visible ? "静帧预演 V" + visible.versionNumber : "静帧计划缺图") + " · " + current
    : !src ? (unavailable ? unavailable + "暂不可用" : "还没有画面")
    : current + (unavailable ? " · " + unavailable + "暂不可用" : "");

  function rehearse(id: string, move: StillTrial["move"]) {
    videoRef.current?.pause();
    setTrial({ id, move });
    setOpen(false);
  }
  function showOptions() {
    if (!open) videoRef.current?.pause();
    setOpen(!open);
  }
  function choose(actionFn: () => void) {
    setOpen(false);
    actionFn();
  }

  return (
    <div data-testid="shot-local-options" className="relative flex-1 min-h-0 min-w-0 flex flex-col">
      <div className="flex items-center shrink-0 gap-1 min-w-0 px-2 pt-1.5 overflow-x-auto">
        <span role="status" title={status} className="flex-1 truncate text-[11px] text-[var(--text-secondary)]">{status}</span>
        {trial || (usePlan && activeTake?.kind === "video") ? (
          <button type="button" className={action} data-testid="shot-view-current"
            onClick={() => { setTrial(null); setShowEdit(true); }}>看当前版</button>
        ) : showEdit && shot.videoPlanMode === "still_motion" ? (
          <button type="button" className={action} onClick={() => setShowEdit(false)}>看静帧计划</button>
        ) : image ? (
          <button type="button" className={action} data-testid="shot-try-push"
            onClick={() => rehearse(image.id, shot.cameraMove === "缓拉" ? "缓拉" : "缓推")}>试推拉</button>
        ) : null}
        <button type="button" className={accent} data-testid="shot-options-open" aria-controls={panelId}
          aria-expanded={open} onClick={showOptions}>
          {missing.length ? "可用做法" : "本镜做法"} <ChevronDown className="w-3 h-3" />
        </button>
      </div>
      <div className="relative flex-1 min-h-0 min-w-0 p-1.5 lg:p-3 flex items-center justify-center overflow-hidden [container-type:size]">
        <div className={`relative rounded-xl overflow-hidden bg-[var(--bg-surface)] border border-[var(--border-subtle)] shadow-2xl flex items-center justify-center ${dragging ? "aivora-drop-active" : ""} ${portrait ? "h-full max-h-[460px] aspect-[9/16]" : "w-full max-w-[min(780px,177.7778cqh)] max-h-full aspect-video"}`}>
          {src && video ? (
            <TrimmedShotVideo shot={shot} takeId={visible?.id} src={src} speechSrc={props.speechSrc}
              preservedAudioSrc={props.preservedAudioSrc} videoRef={videoRef} />
          ) : src ? (
            <ShotStillPreview key={src} shot={shot} src={src} trial={trial} />
          ) : (
            <button type="button" className="flex flex-col items-center gap-2 text-[var(--text-muted)] cursor-pointer p-2 text-xs" onClick={showOptions}>
              <ImageIcon className="w-7 h-7" />
              {trial ? "图片已变化，请重新选择" : canAddCard ? "导入素材或先用图卡" : "选择本镜画面"}
            </button>
          )}
          {dragging && <div className="absolute inset-0 bg-[var(--accent-primary)]/20 flex items-center justify-center pointer-events-none">
            <span className="px-4 py-2 rounded-xl bg-[var(--bg-overlay-chip)] text-white text-xs">松手加入「{shot.title}」候选</span>
          </div>}
          {shot.subtitle && !liveCard && (
            <div data-testid="storyboard-subtitle-overlay" className={`absolute ${video ? "bottom-14" : "bottom-3"} inset-x-4 text-center pointer-events-none`}>
              <span className="inline-block px-3 py-1 rounded-md bg-black/72 text-[13px] text-white font-medium">{shot.subtitle}</span>
            </div>
          )}
        </div>
        {open && (
          <section id={panelId} aria-label="本镜可用做法" data-testid="shot-options-panel"
            onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); setOpen(false); } }}
            className="absolute z-10 inset-x-2 top-1 max-h-[95%] max-w-lg ml-auto overflow-y-auto p-3 [&>*]:shrink-0 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] shadow-lg flex flex-col gap-2 text-xs">
            <div className="flex items-center justify-between gap-2">
              <strong className="truncate text-[var(--text-primary)]">{shot.title}</strong>
              <button type="button" aria-label="收起本镜做法" onClick={() => setOpen(false)} className={action}><X className="w-3 h-3" /></button>
            </div>
            <p>{shot.locked ? "已锁定。可预演，解锁后再编辑。" : "先在本机做试片，无需新增账号。导入只加入候选。"}</p>
            <div className="flex flex-wrap gap-1.5 items-center">
              <button type="button" disabled={saveFailed} className={action} data-testid="shot-option-import-image"
                onClick={() => choose(() => props.onImport("image"))}>导入图片</button>
              <button type="button" disabled={saveFailed} className={action} data-testid="shot-option-import-video"
                onClick={() => choose(() => props.onImport("video"))}>导入视频</button>
              {canAddCard && <RhythmCardsButton shotId={shot.id} />}
              <TitleShotButton key={shot.id} shot={shot} />
            </div>
            {saveFailed && <p role="alert">请先处理保存失败，再导入或交接。</p>}
            {card && <p>图卡只供试片。{!image && "导入图片后可试推拉。"}</p>}
            {raster.length > 0 && (
              <>
                <p>本机静音预演 · {resolveShotTrimWindow(shot).activePlaybackSec} 秒。仅试运镜，保留选版和设置。</p>
                {raster.map((t) => (
                  <div key={t.id} className="flex flex-wrap gap-2 items-center">
                    <span>V{t.versionNumber} {t.id === shot.selectedImageTakeId ? "已选图片" : "候选图"}</span>
                    {(["缓推", "缓拉"] as const).map((move) => (
                      <button type="button" key={move} className={action} onClick={() => rehearse(t.id, move)}
                        aria-label={`预演 V${t.versionNumber} ${move}`}>{move}</button>
                    ))}
                  </div>
                ))}
                <p>采用时在下方选图片，再到「景别与运镜」设置运镜。已有视频时另点「改用静帧」，视频将退出剪辑，请核对原声。</p>
              </>
            )}
            <div className="border-t border-[var(--border-subtle)] pt-2 flex flex-col gap-1">
              {capabilities.map((c) => <p key={c.cap} data-capability={c.cap} data-available={c.available} className="break-words">
                {c.cap === "image" ? "生图" : "视频生成"}（{c.source}） · {c.reason || (c.available ? "已配置，生成前另行确认" : "未确认可用")}
              </p>)}
            </div>
            <div className="flex gap-2 flex-wrap">
              <button type="button" className={action} data-testid="shot-option-models" onClick={() => choose(() => openCenter(true))}>查看模型中心</button>
              <button type="button" className={action} disabled={saveFailed} data-testid="shot-option-flow"
                onClick={() => choose(props.onReviewFlow)}>本机核对 Flow 交接稿</button>
            </div>
            <p>关闭后回到本镜。核对稿不会上传素材或生成视频，网页生成另计积分。</p>
          </section>
        )}
      </div>
    </div>
  );
}
