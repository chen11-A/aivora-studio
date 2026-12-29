import { hasRepair } from "@shared/repair-triage";
import { FlowNotesPanel } from "./FlowNotesPanel";
import { failedReview, REVIEW_BLOCKED } from "../../lib/candidate-review";
import { useStudioStore } from "../../store/useStudioStore";
import { FlowReturnButton } from "./FlowReturnButton";
import { Check, Columns2, Download, ExternalLink, Package, Plus, Star, Upload, X } from "lucide-react";
import { isVideoMediaPath } from "@shared/media-selection";
import { trialStill } from "./shot-local-options";
import type { Shot, Take } from "@shared/types/domain";
import type { ExternalDownloadEvent } from "@shared/types/external-pack";
import { useEffect, useState } from "react";
import { CandidateRetimingDialog } from "./CandidateRetimingDialog";

export function StoryboardTakeFilmstrip(props: {
  currentShot: Shot | null;
  currentShotLabel: string;
  shotTakes: Take[];
  activeTake: Take | null;
  detectedDownload: ExternalDownloadEvent | null;
  assigningDownload?: boolean;
  resolveSrc: (mediaPath: string | null | undefined) => string | null;
  onDismissDownload: () => void;
  onAdoptDownload: (ev: ExternalDownloadEvent) => void;
  onReviewFlow: () => void;
  onOpenExternalPack: () => void;
  onOpenCompare?: () => void;
  onToggleStarTake?: (take: Take) => void;
  onImportTake: (shotId: string, kind: "video" | "image", adoptImmediately?: boolean) => void;
  onAddSyntheticTake: (shotId: string) => void;
  onSelectTake: (shotId: string, takeId: string, kind: Take["kind"], options?: { keepOriginalAudio?: boolean; candidateTiming?: import("@shared/candidate-video-timing").CandidateVideoTiming }) => void;
  onUseStillImage?: (shotId: string) => void;
}) {
  const workspace = useStudioStore(s => s.workspace);
  const projectId = workspace?.project.id;
  const [retiming, setRetiming] = useState<{ shotId: string; takeId: string } | null>(null);
  useEffect(() => { setRetiming(null); }, [props.currentShot?.id]);
  const {
    currentShot,
    currentShotLabel,
    shotTakes,
    activeTake,
    detectedDownload,
    assigningDownload = false,
    resolveSrc,
    onDismissDownload,
    onAdoptDownload,
    onReviewFlow,
    onOpenExternalPack,
    onOpenCompare,
    onToggleStarTake,
    onImportTake,
    onAddSyntheticTake,
    onSelectTake,
    onUseStillImage,
  } = props;

  const repairLock = Boolean(workspace && currentShot && hasRepair(workspace.project.id, currentShot, workspace.takes));
  const usableStill = currentShot && shotTakes.find((t) => t.shotId === currentShot.id && t.kind === "image" &&
    t.id === currentShot.selectedImageTakeId && trialStill(t));

  return (
    <>
      {detectedDownload && currentShot && (
        <div
          data-testid="detected-download-banner"
          className="aivora-attention-in mx-4 mb-2 px-3 py-2 rounded-xl bg-[var(--accent-success-soft)] border border-[var(--accent-success-border)] flex items-center justify-between gap-3 shrink-0"
        >
          <div className="flex items-center gap-2 min-w-0 text-[12px] text-[var(--accent-success-ink)]">
            <Download className="w-4 h-4 text-[var(--accent-success-text)] shrink-0" />
            <span className="truncate">
              检测到新下载{detectedDownload.mediaKind === "video" ? "视频" : "图片"}：
              <strong className="font-semibold text-[var(--text-primary)]">{detectedDownload.fileName}</strong>
            </span>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              data-testid="btn-adopt-detected-download"
              disabled={assigningDownload}
              onClick={() => onAdoptDownload(detectedDownload)}
              className="aivora-pressable h-7 px-2.5 rounded-lg bg-[var(--accent-success)] hover:bg-[var(--accent-success-hover)] text-white text-[11px] font-semibold cursor-pointer max-w-[220px] truncate"
              title={`将 ${detectedDownload.fileName} 归入「${currentShotLabel}」（仅新增候选版本）`}
            >
              归入「{currentShotLabel}」
            </button>
            <button
              type="button"
              aria-label="忽略"
              onClick={onDismissDownload}
              className="aivora-pressable p-1 rounded-md hover:bg-[var(--bg-hover)] text-[var(--accent-success-text)] cursor-pointer"
              title="忽略"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      <div
        className="min-h-[118px] shrink-0 bg-[var(--bg-surface)] border-t border-[var(--border-subtle)] px-3 sm:px-4 py-2.5 flex flex-col gap-2"
        data-testid="take-filmstrip"
      >
        <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 shrink-0">
          <span className="text-[11px] font-semibold text-[var(--text-secondary)] tabular-nums">
            候选版本（{shotTakes.length}
            <span className="hidden sm:inline"> · ↑/↓ 切镜 · 候选区 1~9 聚焦版本，回车采用</span>）
          </span>
          {currentShot && (
            <div className="flex flex-wrap items-center gap-x-2 sm:gap-x-2.5 gap-y-1.5 min-w-0 [&>button]:shrink-0">
              {onOpenCompare && shotTakes.length > 0 && (
                <button
                  type="button"
                  data-testid="btn-open-take-compare"
                  onClick={onOpenCompare}
                  className="aivora-pressable text-[11px] text-[var(--accent-primary-text)] hover:underline flex items-center gap-1 cursor-pointer"
                  title="打开同屏 A/B 对比播放与抽卡版本管理篮"
                >
                  <Columns2 className="w-3 h-3" />
                  <span>A/B对比篮</span>
                </button>
              )}
              {onUseStillImage && currentShot.selectedVideoTakeId && usableStill && (
                <button
                  type="button"
                  data-testid="btn-use-still-image"
                  disabled={currentShot.locked} onClick={() => onUseStillImage(currentShot.id)}
                  className="aivora-pressable text-[11px] text-[var(--accent-amber-text)] hover:underline cursor-pointer"
                  title="停用当前成片视频，改用已选首帧图片作为本镜画面（视频候选仍保留可随时切回）"
                >
                  改用静帧
                </button>
              )}
              <button
                type="button"
                data-testid="btn-review-flow"
                onClick={onReviewFlow}
                className="aivora-pressable text-[11px] text-[var(--accent-primary-text)] hover:underline flex items-center gap-1 cursor-pointer"
                title="先在本机核对文字和参考图，无需 API 密钥。此步不会打开网页或发送素材。"
              >
                <ExternalLink className="w-3 h-3" />
                <span>核对本镜并转交 Flow</span>
              </button>
              <button
                type="button"
                data-testid="open-external-pack-btn"
                onClick={onOpenExternalPack}
                className="aivora-pressable text-[11px] text-[var(--accent-primary-text)] hover:underline flex items-center gap-1 cursor-pointer"
                title="导出网页外采镜头包、配置下载监听或批量回流"
              >
                <Package className="w-3 h-3" />
                <span>网页外采</span>
              </button>
              <button
                type="button"
                data-testid="import-video-candidate"
                onClick={() => onImportTake(currentShot.id, "video")}
                className="aivora-pressable text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] flex items-center gap-1 cursor-pointer"
              >
                <Upload className="w-3 h-3" />
                <span>导入视频候选</span>
              </button>
              <FlowReturnButton shot={currentShot} />
              {projectId && <FlowNotesPanel projectId={projectId} shot={currentShot}/>}
              <button type="button" data-testid="import-video-and-adopt" disabled={currentShot.locked || repairLock}
              title={repairLock ? "返修锁定原声，请先导入候选再保声采用" : undefined} onClick={() => onImportTake(currentShot.id, "video", true)} className="aivora-pressable text-[11px] text-[var(--text-secondary)] hover:underline">导入并采用视频</button>
              <button
                type="button"
                data-testid="import-image-candidate"
                onClick={() => onImportTake(currentShot.id, "image")}
                className="aivora-pressable text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] flex items-center gap-1 cursor-pointer"
              >
                <Upload className="w-3 h-3" />
                <span>导入图片候选</span>
              </button>
              <button type="button" data-testid="import-image-and-adopt" disabled={currentShot.locked} onClick={() => onImportTake(currentShot.id, "image", true)} className="aivora-pressable text-[11px] text-[var(--text-secondary)] hover:underline">导入并采用图片</button>
              <button
                type="button"
                data-testid="add-take-btn"
                onClick={() => onAddSyntheticTake(currentShot.id)}
                className="aivora-pressable text-[11px] text-[var(--accent-primary-text)] hover:underline flex items-center gap-1 cursor-pointer hidden md:flex"
              >
                <Plus className="w-3 h-3" />
                <span>新增一版</span>
              </button>
            </div>
          )}
        </div>
        <div data-take-keyboard-region tabIndex={0} aria-label="候选版本，数字键聚焦，回车采用" className="flex items-center gap-2.5 overflow-x-auto pb-0.5">
          {shotTakes.map((take) => {
            const isAdopted =
              take.kind === "video"
                ? take.id === currentShot?.selectedVideoTakeId
                : take.id === currentShot?.selectedImageTakeId;
            const selected = isAdopted && take.id === activeTake?.id;
            const isSelectedFirstFrame =
              !selected && take.kind === "image" && take.id === currentShot?.selectedImageTakeId;
            const isCandidatePreview = !isAdopted && take.id === activeTake?.id;
            const src = resolveSrc(take.mediaPath);
            const isVid = isVideoMediaPath(take.mediaPath);
            const blocked = Boolean(projectId && currentShot && take.kind === "video" &&
              failedReview({ projectId, shot: currentShot, take }));
            const canKeepOriginalAudio =
              !blocked && !isAdopted &&
              isVid &&
              Boolean(currentShot?.selectedVideoTakeId || currentShot?.selectedSpeechTakeId || currentShot?.preservedNativeAudio);
            const hoverTitle = [
              `版本 ${take.versionNumber} · ${take.providerInfo || "本地候选"}`,
              take.promptSnapshot ? `提示词快照：${take.promptSnapshot}` : "",
            ]
              .filter(Boolean)
              .join("\n");
            return (
              <div key={take.id} className="relative shrink-0 w-[128px] h-[68px]" title={hoverTitle}>
                <button
                  type="button"
                  data-testid={`take-card-${take.versionNumber}`}
                  data-take-keyboard-item
                  disabled={blocked}
                  title={blocked ? REVIEW_BLOCKED : repairLock && isVid ? "返修仅换画面，锁定原声与剪点" : undefined}
                  onClick={() => {
                    if (!currentShot) return;
                    if (repairLock && take.kind === "video") {
                      if (take.id !== currentShot.selectedVideoTakeId)
                        onSelectTake(currentShot.id, take.id, take.kind, { keepOriginalAudio: true });
                    } else onSelectTake(currentShot.id, take.id, take.kind);
                  }}
                  className={`aivora-pressable relative w-full h-full rounded-lg overflow-hidden border-2 cursor-pointer ${
                    selected
                      ? "border-[var(--accent-success)] ring-1 ring-[var(--accent-success-border)]"
                      : isSelectedFirstFrame
                        ? "border-[var(--accent-primary)] opacity-95"
                        : isCandidatePreview
                          ? "border-[var(--accent-amber)] opacity-95"
                          : "border-[var(--border-subtle)] opacity-80 hover:opacity-100 hover:border-[var(--border-strong)]"
                  }`}
                >
                  {src && isVid ? (
                    <video src={src} muted preload="metadata" className="w-full h-full object-cover" />
                  ) : src ? (
                    <img src={src} alt={`版本 ${take.versionNumber}`} className="w-full h-full object-cover" />
                  ) : null}
                  {isVid && (
                    <span className="absolute top-1 right-1 px-1 py-0.5 rounded bg-[var(--bg-overlay-chip)] text-[9px] text-[#93c5fd] tabular-nums">
                      视频{take.durationSec ? ` ${take.durationSec}s` : ""}
                    </span>
                  )}
                  <div className="absolute inset-x-0 bottom-0 px-1.5 py-0.5 bg-[var(--bg-overlay-chip)] flex items-center justify-between text-[10px]">
                    <span className="text-white font-medium tabular-nums">版本 {take.versionNumber}</span>
                    {blocked ? (
                      <span className="text-amber-300">{selected ? "使用中 · 需返修" : "需返修"}</span>
                    ) : selected ? (
                      <span className="inline-flex items-center gap-0.5 text-[#34d399] font-semibold aivora-icon-pop">
                        <Check className="w-2.5 h-2.5" />
                        使用中
                      </span>
                    ) : isSelectedFirstFrame ? (
                      <span className="text-[#93c5fd] font-semibold">已选首帧</span>
                    ) : (
                      <span className="text-[#fbbf24] font-semibold">点此采用</span>
                    )}
                  </div>
                </button>
                {onToggleStarTake && (
                  <button
                    type="button"
                    data-testid={`btn-star-take-${take.versionNumber}`}
                    aria-label={`星标收藏版本 ${take.versionNumber}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      onToggleStarTake(take);
                    }}
                    className={`absolute top-1 ${canKeepOriginalAudio ? "right-12" : "left-1"} z-10 p-0.5 rounded bg-black/60 cursor-pointer ${
                      take.favorite ? "text-amber-400" : "text-white/60 hover:text-amber-300"
                    }`}
                  >
                    <Star className="w-2.5 h-2.5" fill={take.favorite ? "currentColor" : "none"} />
                  </button>
                )}
                {canKeepOriginalAudio && currentShot && (
                  <>
                  <button
                    type="button"
                    data-testid={`btn-keep-audio-take-${take.versionNumber}`}
                    onClick={() => onSelectTake(currentShot.id, take.id, "video", { keepOriginalAudio: true })}
                    title="只替换为该版画面，自动保留旧版原声或当前配音并静音新画面底噪"
                    className="aivora-pressable absolute top-1 left-1 z-10 px-1 py-0.5 rounded bg-[#059669]/90 hover:bg-[#10b981] text-white text-[9px] font-medium cursor-pointer shadow"
                  >
                    留原声换画
                  </button>
                  <button type="button" data-testid={`btn-retime-audio-take-${take.versionNumber}`} onClick={() => setRetiming({ shotId: currentShot.id, takeId: take.id })} className="absolute bottom-6 left-1 z-10 rounded bg-emerald-800 px-1 py-0.5 text-[9px] text-white">变速保原声</button>
                  </>
                )}
              </div>
            );
          })}
        </div>
      </div>
      {retiming && currentShot?.id === retiming.shotId && (() => {
        const take = shotTakes.find((item) => item.id === retiming.takeId);
        return take ? <CandidateRetimingDialog key={`${currentShot.id}-${take.id}`} shot={currentShot} take={take} onClose={() => setRetiming(null)} onConfirm={(candidateTiming) => { setRetiming(null); onSelectTake(currentShot.id, take.id, "video", { keepOriginalAudio: true, candidateTiming }); }} /> : null;
      })()}
    </>
  );
}
