import { PaperInkEditor } from "./PaperInkEditor";
import { hasRepair } from "@shared/repair-triage";
import { retakeLabel } from "@shared/retake-credit";
import { CandidateReview, failedReview, reviewKey, ReviewDraftNotice } from "./CandidateReview";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Check, Columns2, Pause, Play, RotateCcw, Star, Trash2 } from "lucide-react";
import { isVideoMediaPath } from "@shared/media-selection";
import type { Shot, Take } from "@shared/types/domain";
import { ModalShell } from "../../components/ui/OverlayShell";
import { captureWorkspaceReply } from "../../store/studio-session";
import { getDesktopClient } from "../../lib/desktop-client";
import { useStudioStore } from "../../store/useStudioStore";

import { CandidateEpisodeComparison, useCandidateActions } from "./CandidateActions";

type FilterKind = "all" | "video" | "image" | "speech" | "favorite";

export function TakeCompareModal(props: {
  open: boolean;
  onClose: () => void;
  projectId: string;
  shot: Shot;
  allShotTakes: Take[];
  resolveSrc: (mediaPath: string | null | undefined) => string | null;
  onSelectTake: (shotId: string, takeId: string, kind: Take["kind"], options?: { keepOriginalAudio: boolean }) => void;
}) {
  const reply = captureWorkspaceReply();
  const { open, onClose, projectId, shot, allShotTakes, resolveSrc, onSelectTake } = props;
  const showToast = useStudioStore((s) => s.showToast);

  const actions = useCandidateActions(projectId, shot);
  const [filter, setFilter] = useState<FilterKind>("all");
  const visualTakes = useMemo(
    () => allShotTakes.filter((t) => t.kind === "video" || t.kind === "image"),
    [allShotTakes],
  );
  const defaultA =
    visualTakes.find((t) => t.id === shot.selectedVideoTakeId || t.id === shot.selectedImageTakeId)?.id ??
    visualTakes[0]?.id ??
    "";
  const defaultB =
    visualTakes.find((t) => t.id !== defaultA)?.id ?? defaultA;

  const [preferKeepAudio, setKeepAudio] = useState(true);
  const repairLock = useStudioStore(s => hasRepair(projectId, shot,
    s.workspace?.project.id === projectId ? s.workspace.takes : allShotTakes));
  const keepAudio = repairLock || preferKeepAudio;
  const canKeep = Boolean(shot.selectedVideoTakeId || shot.selectedSpeechTakeId || shot.preservedNativeAudio);
  const [slotAId, setSlotAId] = useState<string>(defaultA);
  const [slotBId, setSlotBId] = useState<string>(defaultB);
  const [syncPlaying, setSyncPlaying] = useState(false);
  const [audioSlot, setAudioSlot] = useState<"A" | "B" | "none">("A");

  const videoARef = useRef<HTMLVideoElement | null>(null);
  const videoBRef = useRef<HTMLVideoElement | null>(null);
  const finish = useCallback((ended?: HTMLVideoElement) => {
    const end = shot.trimOutSec > (shot.trimInSec ?? 0) ? shot.trimOutSec : shot.durationSec;
    const players = [videoARef.current, videoBRef.current].filter((v): v is HTMLVideoElement => !!v);
    const first = ended ?? players.find((v) => v.ended);
    if (!first && !players.some((v) => v.currentTime >= end)) return false;
    const at = first ? Math.min(end, Number.isFinite(first.duration) ? first.duration : first.currentTime) : end;
    for (const v of players) v.pause();
    if (syncPlaying) {
      for (const v of players) if (v.currentTime !== at) v.currentTime = at;
    }
    setSyncPlaying(false);
    return true;
  }, [syncPlaying, shot.trimInSec, shot.trimOutSec, shot.durationSec]);
  useEffect(() => {
    if (!syncPlaying) return;
    let frame = 0;
    const check = () => {
      if (finish()) return;
      frame = requestAnimationFrame(check);
    };
    frame = requestAnimationFrame(check);
    return () => cancelAnimationFrame(frame);
  }, [syncPlaying, finish]);

  const chooseAudio = (slot: "A" | "B" | "none") => {
    if (videoARef.current) videoARef.current.muted = true;
    if (videoBRef.current) videoBRef.current.muted = true;
    const selected = slot === "A" ? videoARef.current : slot === "B" ? videoBRef.current : null;
    if (selected) selected.muted = false;
    setAudioSlot(slot);
  };

  const filteredTakes = useMemo(() => {
    return [...allShotTakes]
      .sort((a, b) => b.versionNumber - a.versionNumber)
      .filter((t) => {
        if (filter === "favorite") return Boolean(t.favorite);
        if (filter === "all") return true;
        return t.kind === filter;
      });
  }, [allShotTakes, filter]);

  const takeA = visualTakes.find((t) => t.id === slotAId) ?? visualTakes[0] ?? null;
  const takeB = visualTakes.find((t) => t.id === slotBId) ?? visualTakes[1] ?? takeA;

  const [reviewSlot, setReviewSlot] = useState<"A" | "B" | null>(null);
  const [, refreshReview] = useState(0);
  const reviewTake = reviewSlot === "A" ? takeA : reviewSlot === "B" ? takeB : null;
  const reviewTarget = reviewTake?.kind === "video" && !reviewTake.rejected ? { projectId, shot, take: reviewTake } : null;
  const toggleSyncPlay = () => {
    const next = !syncPlaying;
    setSyncPlaying(next);
    for (const el of [videoARef.current, videoBRef.current]) {
      if (!el) continue;
      if (next) {
        const start = Math.max(0, shot.trimInSec ?? 0);
        const end = shot.trimOutSec > start ? shot.trimOutSec : shot.durationSec;
        if (el.currentTime < start || el.currentTime >= end) el.currentTime = start;
        el.playbackRate = shot.playbackRate ?? 1;
        void el.play().catch(() => undefined);
      }
      else el.pause();
    }
  };

  const restartSync = () => {
    for (const el of [videoARef.current, videoBRef.current]) {
      if (!el) continue;
      el.currentTime = Math.max(0, shot.trimInSec ?? 0);
      if (syncPlaying) void el.play().catch(() => undefined);
    }
  };

  const isTakeSelectedOnShot = (t: Take) =>
    t.isSelected ||
    t.id === shot.selectedVideoTakeId ||
    t.id === shot.selectedImageTakeId ||
    t.id === shot.selectedSpeechTakeId;

  async function handleToggleFavorite(take: Take) {
    const res = await getDesktopClient().updateTakeMeta({
      projectId,
      takeId: take.id,
      favorite: !take.favorite,
    });
    if (res.ok && res.workspace) { if (!reply.apply(res.workspace)) return; }
    else if (!res.ok) showToast(res.message);
  }

  async function handleDeleteCandidate(take: Take) {
    const res = await getDesktopClient().deleteCandidateTake({
      projectId,
      shotId: shot.id,
      takeId: take.id,
    });
    if (res.ok && res.workspace) {
      if (!reply.apply(res.workspace)) return;
    }
    showToast(res.message);
  }

  const renderSlot = (slotLabel: "A" | "B", take: Take | null) => {
    if (!take) {
      return (
        <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-4 flex items-center justify-center text-[12px] text-[var(--text-muted)]">
          暂无可对比画面版本
        </div>
      );
    }
    const src = resolveSrc(take.mediaPath);
    const isVid = isVideoMediaPath(take.mediaPath);
    const adopted = isTakeSelectedOnShot(take);
    const blocked = isVid && failedReview({ projectId, shot, take });
    const locked = actions.frozen || !!take.rejected;
    return (
      <div
        data-testid={`ab-compare-slot-${slotLabel}`}
        className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-2.5 flex flex-col gap-2 min-w-0"
      >
        <div className="flex items-center justify-between gap-2 text-[11px]">
          <span className="font-semibold text-[var(--text-primary)] truncate">
            槽位 {slotLabel} · 版本 {take.versionNumber} ({take.kind === "video" ? "视频" : "首帧图"})
          </span>
          <button
            type="button"
            data-testid={`btn-adopt-slot-${slotLabel}`}
            disabled={locked || adopted || blocked || actions.busy}
            title={blocked ? "此版需返修，请先复核审片结论" : undefined}
            onClick={() => take.kind === "video" && canKeep && keepAudio
              ? onSelectTake(shot.id, take.id, take.kind, { keepOriginalAudio: true })
              : onSelectTake(shot.id, take.id, take.kind)}
            className={`h-6 px-2 rounded-md text-[10px] font-semibold inline-flex items-center gap-1 cursor-pointer ${
              adopted
                ? "bg-[var(--accent-success-soft)] text-[var(--accent-success-text)] cursor-default"
                : "bg-[var(--accent-primary)] text-white hover:bg-[var(--accent-primary-hover)]"
            }`}
          >
            <Check className="w-3 h-3" />
            <span>{adopted ? "当前已采用" : take.rejected ? "已拒绝" : actions.frozen ? "冻结中" : `采用 ${slotLabel} 版`}</span>
          </button>
        </div>

        {isVid && !take.rejected && (
          <button type="button" className="btn-secondary text-[11px]" data-testid={`review-candidate-${slotLabel}`}
            onClick={() => setReviewSlot(reviewSlot === slotLabel ? null : slotLabel)}>
            {reviewSlot === slotLabel ? "收起审片" : blocked ? "复核返修意见" : "审片此版本"}
          </button>
        )}
        <div className="aspect-video w-full rounded-lg bg-black overflow-hidden flex items-center justify-center">
          {src && isVid ? (
            <video
              ref={slotLabel === "A" ? videoARef : videoBRef}
              src={src}
              playsInline
              controls
              muted={audioSlot !== slotLabel}
              onVolumeChange={(event) => { if (!event.currentTarget.muted && audioSlot !== slotLabel) chooseAudio(slotLabel); }}
              onTimeUpdate={(event) => {
                const end = shot.trimOutSec > (shot.trimInSec ?? 0) ? shot.trimOutSec : shot.durationSec;
                if (event.currentTarget.currentTime >= end) finish();
              }}
              onEnded={(event) => finish(event.currentTarget)}
              className="w-full h-full object-contain"
            />
          ) : src ? (
            <img src={src} alt={`版本 ${take.versionNumber}`} className="w-full h-full object-contain" />
          ) : null}
        </div>

        <div className="text-[10px] text-[var(--text-muted)] flex flex-col gap-0.5">
          <div className="truncate">
            来源：<span className="text-[var(--text-secondary)]">{take.providerInfo || "本地素材"}</span>
            {take.durationSec ? ` · ${take.durationSec}s` : ""}
          </div>
          {take.promptSnapshot && (
            <div
              data-testid={`slot-${slotLabel}-prompt-snapshot`}
              className="line-clamp-2 text-[var(--text-secondary)] bg-[var(--bg-surface)] rounded px-1.5 py-1 border border-[var(--border-subtle)]"
              title={retakeLabel(take)}
            >
              提示词快照：{retakeLabel(take)}
            </div>
          )}
        </div>
      </div>
    );
  };

  return (
    <ModalShell
      open={open}
      onClose={onClose}
      ariaLabel={`抽卡对比与版本管理 · ${shot.title}`}
      maxWidthClass="max-w-4xl"
    >
      <div data-testid="take-compare-modal" className="p-4 sm:p-5 flex flex-col gap-3.5 max-h-[85vh] overflow-y-auto">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2 min-w-0">
            <Columns2 className="w-4 h-4 text-[var(--accent-primary-text)] shrink-0" />
            <div className="min-w-0">
              <h3 className="text-[14px] font-semibold text-[var(--text-primary)] truncate">
                抽卡同屏 A/B 对比与历史版本篮 · {shot.title}
              </h3>
              <p className="text-[11px] text-[var(--text-muted)]">
                支持双画面同步播放对比、查看生成提示词快照、星标收藏与清理未采用废片
              </p>
              {canKeep && <label className="text-xs"><input type="checkbox" checked={keepAudio}
                disabled={repairLock} onChange={e => setKeepAudio(e.target.checked)} />采用视频时保留原声{repairLock && "（返修锁定）"}</label>}
              <div aria-label="对比声音" className="flex gap-2 text-xs">单镜素材原声（非整场混音）：{(["A", "B", "none"] as const).map((slot) => <button key={slot} type="button" aria-pressed={audioSlot === slot} data-testid={`ab-audio-${slot}`} onClick={() => chooseAudio(slot)}>{slot === "none" ? "静音" : `仅 ${slot}`}</button>)}</div>
              <p className="text-[11px] text-[var(--text-muted)]">同步播放按项目入点和出点截断；先结束的一侧会停止两侧。</p>
            </div>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              data-testid="btn-ab-sync-play"
              onClick={toggleSyncPlay}
              className="aivora-pressable h-7 px-2.5 rounded-lg bg-[var(--accent-primary)] text-white text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer"
            >
              {syncPlaying ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
              <span>{syncPlaying ? "同步暂停" : "双屏同步播放"}</span>
            </button>
            <button
              type="button"
              onClick={restartSync}
              title="双屏回到 0s 重播"
              className="btn-secondary h-7 px-2 text-[11px]"
            >
              <RotateCcw className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        {/* Side-by-side A/B stage */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          {renderSlot("A", takeA)}
          {renderSlot("B", takeB)}
        </div>

        {takeB?.kind === "video" && takeB.mediaSha256 && !takeB.isSelected && !takeB.rejected &&
          shot.selectedVideoTakeId !== takeB.id && resolveSrc(takeB.mediaPath) &&
          <PaperInkEditor key={JSON.stringify([projectId,shot.episodeId,shot.id,takeB.id,takeB.mediaSha256])}
            projectId={projectId} episodeId={shot.episodeId} shotId={shot.id} takeId={takeB.id}
            protection={takeB.inkProtection} versions={allShotTakes} version={takeB.versionNumber} sha={takeB.mediaSha256} src={resolveSrc(takeB.mediaPath)!} />}
        <ReviewDraftNotice projectId={projectId} shot={shot} activeKey={reviewTarget ? reviewKey(reviewTarget) : undefined}/>
        {reviewTarget && <CandidateReview key={reviewKey(reviewTarget)} {...reviewTarget}
          changed={() => refreshReview(n => n + 1)}
          peer={reviewSlot === "A" ? takeB : takeA}
          now={() => {
            const video = reviewSlot === "A" ? videoARef.current : videoBRef.current;
            if (!video || !video.paused || video.seeking || video.readyState < 2) return;
            return video.currentTime;
          }}
          seek={time => {
            setSyncPlaying(false);
            for (const el of [videoARef.current, videoBRef.current]) {
              if (el) { el.pause(); el.currentTime = time; }
            }
          }} />}

        {actions.impact && <p className="text-xs" data-testid="candidate-impact">
          {actions.frozen ? "本镜受保护，暂停改动。" : "采用和撤销均在本地，无在线费用。"}
          {keepAudio && canKeep ? "保留原声、时长和剪点。" : "直接换版可能改变原声，需复核剪点。"}
          {actions.impact.episodeNotes.join(" ")} 需复核的接缝或邻镜
          {[...actions.impact.direct, ...actions.impact.review].filter(i => i.shot.id !== shot.id).map(i => i.shot.title).join("、") || "无"}。
          采用后核对本镜字幕。拒绝保留素材及已存审片意见。
        </p>}
        {open && (shot.selectedVideoTakeId || shot.selectedImageTakeId) && takeB?.kind === "video" && !isTakeSelectedOnShot(takeB) && !takeB.rejected &&
          <CandidateEpisodeComparison key={JSON.stringify([actions.snapshot,takeB.id])} projectId={projectId}
            shot={shot} take={takeB} snapshot={actions.snapshot}
            pause={() => { setSyncPlaying(false); videoARef.current?.pause(); videoBRef.current?.pause(); }} />}
        {/* Filter bar & full take table */}
        <div className="flex items-center justify-between gap-2 pt-1 border-t border-[var(--border-subtle)]">
          <div className="flex items-center gap-1 flex-wrap">
            {(
              [
                ["all", `全部 (${allShotTakes.length})`],
                ["video", `视频 (${allShotTakes.filter((t) => t.kind === "video").length})`],
                ["image", `首帧图 (${allShotTakes.filter((t) => t.kind === "image").length})`],
                ["speech", `配音 (${allShotTakes.filter((t) => t.kind === "speech").length})`],
                ["favorite", `★收藏 (${allShotTakes.filter((t) => t.favorite).length})`],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                data-testid={`take-filter-${id}`}
                onClick={() => setFilter(id)}
                className={`h-6 px-2 rounded-md text-[11px] cursor-pointer border ${
                  filter === id
                    ? "bg-[var(--accent-primary-soft)] border-[var(--accent-primary)] text-[var(--accent-primary-text)] font-medium"
                    : "bg-[var(--bg-inset)] border-[var(--border-subtle)] text-[var(--text-secondary)]"
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="flex flex-col gap-1.5 max-h-52 overflow-y-auto pr-1">
          {filteredTakes.map((t) => {
            const adopted = isTakeSelectedOnShot(t);
            const isVisual = t.kind === "video" || t.kind === "image";
            return (
              <div
                key={t.id}
                data-testid={`compare-take-row-${t.id}`}
                className="px-2.5 py-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] flex items-center justify-between gap-2 text-[11px]"
              >
                <div className="flex items-center gap-2 min-w-0">
                  <button
                    type="button"
                    disabled={actions.frozen || actions.busy}
                    data-testid={`btn-modal-star-${t.id}`}
                    aria-label="星标收藏"
                    onClick={() => void handleToggleFavorite(t)}
                    className={`p-0.5 rounded cursor-pointer ${
                      t.favorite ? "text-amber-400" : "text-[var(--text-muted)] hover:text-amber-300"
                    }`}
                  >
                    <Star className="w-3.5 h-3.5" fill={t.favorite ? "currentColor" : "none"} />
                  </button>
                  <span className="font-semibold text-[var(--text-primary)] shrink-0">
                    版本 {t.versionNumber} · {t.kind === "video" ? "视频" : t.kind === "image" ? "图片" : "配音"}
                  </span>
                  <span className="text-[var(--text-muted)] truncate" title={retakeLabel(t) || t.providerInfo}>
                    {t.providerInfo || "本地"}
                    {t.promptSnapshot ? ` · ${retakeLabel(t)}` : ""}
                  </span>
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  {isVisual && (
                    <>
                      <button
                        type="button"
                        onClick={() => setSlotAId(t.id)}
                        className={`h-6 px-1.5 rounded border text-[10px] cursor-pointer ${
                          takeA?.id === t.id
                            ? "border-[var(--accent-primary)] bg-[var(--accent-primary-soft)] text-[var(--accent-primary-text)] font-semibold"
                            : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)]"
                        }`}
                      >
                        置入 A
                      </button>
                      <button
                        type="button"
                        onClick={() => setSlotBId(t.id)}
                        className={`h-6 px-1.5 rounded border text-[10px] cursor-pointer ${
                          takeB?.id === t.id
                            ? "border-[var(--accent-primary)] bg-[var(--accent-primary-soft)] text-[var(--accent-primary-text)] font-semibold"
                            : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)]"
                        }`}
                      >
                        置入 B
                      </button>
                    </>
                  )}
                  {!adopted && t.kind === "video" && <button type="button" className="btn-secondary text-xs"
                    data-testid={`toggle-rejection-${t.id}`} disabled={actions.busy || actions.frozen || !t.mediaSha256}
                    onClick={() => void actions.toggle(t)}>{t.rejected ? "撤销拒绝" : "拒绝本版"}</button>}
                  {!adopted && !t.rejected && (
                    <button disabled={actions.frozen || actions.busy}
                      type="button"
                      data-testid={`btn-delete-candidate-${t.id}`}
                      onClick={() => void handleDeleteCandidate(t)}
                      title="删除未采用的废片候选"
                      className="h-6 px-1.5 rounded border border-[var(--border-subtle)] hover:bg-[var(--accent-danger-soft)] text-[var(--accent-danger-text)] cursor-pointer inline-flex items-center"
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </ModalShell>
  );
}
