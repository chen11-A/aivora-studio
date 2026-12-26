import { FirstFrameCriticalPanel } from "./FirstFrameCriticalPanel";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  AudioLines,
  Eye,
  Paintbrush,
  Palette,
  Scissors,
  Sparkles,
  Wand2,
} from "lucide-react";
import { runZeroTokenContinuityLint } from "@shared/continuity-linter";
import {
  resolveActiveVisualTake,
  resolveConfirmedFirstFrameTake,
  resolveShotTrimWindow,
} from "@shared/media-selection";
import { resolveShotSeamState } from "@shared/shot-seam-helpers";
import type { AuxiliaryActionPreview } from "@shared/types/auxiliary-approval";
import type { ProjectWorkspace, Shot } from "@shared/types/domain";
import type { ShotVisualReviewRecordView } from "@shared/types/v33-export-ipc";
import { usesOmniVideo, videoQuality } from "@shared/video-quality";
import { computeVisualReviewInputDigest } from "@shared/visual-review-digest";
import { getDesktopClient } from "../../lib/desktop-client";
import { useEditHistoryStore } from "../../store/useEditHistoryStore";
import {
  isCurrentStudioSession,
  studioSessionToken,
  useStudioStore,
} from "../../store/useStudioStore";
import { AuxiliaryApprovalCard } from "../editor/ExportV3ExtrasPanelApprovalCard";
import { MaskInpaintModal } from "./MaskInpaintModal";

type LocalVisualNote = {
  key: string;
  inputDigest: string;
  score: number | null;
  issues: string[];
  summary: string;
  sampleTimesSec: number[];
};

export function ShotV3ActionsPanel({
  workspace,
  shot,
}: {
  workspace: ProjectWorkspace;
  shot: Shot;
}) {
  const showToast = useStudioStore((s) => s.showToast);
  const editShot = useStudioStore((s) => s.editShot);
  const modelCenter = useStudioStore((s) => s.modelCenter);
  const omni = usesOmniVideo(modelCenter, shot.modelOverride?.video);
  const draft = videoQuality(omni, shot.modelOverride?.draftQuality) === "draft";

  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [visualNote, setVisualNote] = useState<LocalVisualNote | null>(null);
  const [persistedReview, setPersistedReview] = useState<{
    record: ShotVisualReviewRecordView;
    isStale: boolean;
    staleReason: string | null;
  } | null>(null);
  const [inpaintOpen, setInpaintOpen] = useState(false);
  const [reviewPlaybackOpen, setReviewPlaybackOpen] = useState(false);
  const [reviewApproval, setReviewApproval] = useState<{
    preview: AuxiliaryActionPreview;
    key: string;
  } | null>(null);
  const [syncPreview, setSyncPreview] = useState<{
    oldDurationSec: number;
    newDurationSec: number;
    autoTrimmedOutSec?: number;
    speechTakeId: string;
    speechDurationSec: number;
    visualTakeId: string | null;
    visualDurationSec: number | null;
    updatedAt: string;
  } | null>(null);
  const [retakeIn, setRetakeIn] = useState(0);
  const [retakeOut, setRetakeOut] = useState(Math.min(shot.durationSec, 1.5));

  const visualKey = JSON.stringify([
    workspace.project.id,
    shot,
    workspace.takes.filter((take) => take.shotId === shot.id),
    workspace.assets,
  ]);
  const liveDigest = useMemo(
    () => computeVisualReviewInputDigest(workspace, shot.id, modelCenter),
    [workspace, shot.id, modelCenter],
  );
  const currentKey = useRef(visualKey);
  const requestSequence = useRef(0);
  currentKey.current = visualKey;

  useEffect(() => {
    requestSequence.current += 1;
    setVisualNote(null);
    setPersistedReview(null);
    setBusyKey(null);
    setInpaintOpen(false);
    setReviewPlaybackOpen(false);
    setReviewApproval(null);
    setSyncPreview(null);
    setRetakeIn(0);
    setRetakeOut(Math.min(shot.durationSec, 1.5));
  }, [workspace.project.id, shot.id]);

  // Hydrate persisted visual review record and check digest freshness on mount / shot edits
  useEffect(() => {
    let cancelled = false;
    const session = studioSessionToken();
    const projectId = workspace.project.id;
    void getDesktopClient()
      .getShotVisualReview({ projectId, shotId: shot.id })
      .then((res) => {
        if (cancelled || !isCurrentStudioSession(session, projectId)) return;
        if (res.ok && res.record) {
          setPersistedReview({
            record: res.record,
            isStale: res.isStale,
            staleReason: res.staleReason,
          });
        } else {
          setPersistedReview(null);
        }
      })
      .catch(() => {
        if (!cancelled) setPersistedReview(null);
      });
    return () => {
      cancelled = true;
    };
  }, [workspace.project.id, shot.id, liveDigest]);

  const epShots = useMemo(
    () =>
      workspace.shots
        .filter((s) => s.episodeId === shot.episodeId)
        .sort((a, b) => a.orderIndex - b.orderIndex),
    [workspace.shots, shot.episodeId],
  );
  const lintIssues = useMemo(
    () =>
      runZeroTokenContinuityLint({
        shots: epShots,
        stylePreset: workspace.project.stylePreset,
      }).filter((i) => i.shotId === shot.id),
    [epShots, workspace.project.stylePreset, shot.id],
  );

  const client = getDesktopClient();
  const firstFrameTake = resolveConfirmedFirstFrameTake(shot, workspace.takes);
  const firstFrameUrl = firstFrameTake
    ? client.mediaUrl(workspace.project.id, firstFrameTake.mediaPath)
    : null;
  const visualTake = resolveActiveVisualTake(shot, workspace.takes);
  const reviewVideoUrl =
    visualTake?.kind === "video"
      ? client.mediaUrl(workspace.project.id, visualTake.mediaPath)
      : null;
  const reviewWindow = resolveShotTrimWindow(shot);

  const legacyQcReport = resolveShotSeamState(shot)?.visualQcReport ?? null;
  const activeReviewNote = useMemo(() => {
    if (visualNote) {
      const stale = Boolean(
        (visualNote.inputDigest && liveDigest && visualNote.inputDigest !== liveDigest) ||
          visualNote.key !== visualKey,
      );
      return {
        score: visualNote.score,
        issues: visualNote.issues,
        summary: visualNote.summary,
        sampleTimesSec: visualNote.sampleTimesSec,
        stale,
        staleReason: stale
          ? "视觉审片已过期：镜头内容、选中素材、裁点或模型配置已变化，请重新审片。"
          : null,
      };
    }
    if (persistedReview) {
      const digestMismatch = Boolean(
        liveDigest &&
          (!persistedReview.record.inputDigest ||
            persistedReview.record.inputDigest !== liveDigest),
      );
      const stale = persistedReview.isStale || digestMismatch;
      return {
        score: persistedReview.record.score,
        issues: persistedReview.record.issues,
        summary: persistedReview.record.summary,
        sampleTimesSec: persistedReview.record.sampleTimesSec,
        stale,
        staleReason: stale
          ? persistedReview.staleReason ??
            "视觉审片已过期：镜头内容、选中素材、裁点或模型配置已变化，请重新审片。"
          : null,
      };
    }
    if (legacyQcReport) {
      return {
        score: null,
        issues: legacyQcReport.issues ?? [],
        summary: legacyQcReport.summary ?? "",
        sampleTimesSec: [],
        stale: true,
        staleReason: "旧版审片结果已过期（缺少当前版本摘要绑定），请重新审片。",
      };
    }
    return null;
  }, [visualNote, persistedReview, legacyQcReport, liveDigest, visualKey]);

  async function runAction(
    key: string,
    fn: () => Promise<{ ok: boolean; workspace?: ProjectWorkspace; message: string }>,
  ) {
    const session = studioSessionToken();
    const projectId = workspace.project.id;
    const requestId = ++requestSequence.current;
    setBusyKey(key);
    try {
      const res = await fn();
      if (!isCurrentStudioSession(session, projectId)) return;
      if (res.ok && res.workspace) useStudioStore.getState().applyIncomingWorkspace(res.workspace);
      showToast(res.message);
    } catch (err) {
      if (isCurrentStudioSession(session, projectId)) {
        showToast(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (isCurrentStudioSession(session, projectId) && requestSequence.current === requestId) {
        setBusyKey(null);
      }
    }
  }

  async function handleVisualReview(approvalId?: string) {
    const session = studioSessionToken();
    const projectId = workspace.project.id;
    const requestKey = currentKey.current;
    const requestDigest = liveDigest;
    const requestId = ++requestSequence.current;
    setBusyKey("vlm");
    try {
      const res = (
        approvalId
          ? await client.inspectShotVisualsV33({
              projectId: workspace.project.id,
              shotId: shot.id,
              approvalId,
            })
          : await client.inspectShotVisuals({
              projectId: workspace.project.id,
              shotId: shot.id,
            })
      ) as Awaited<ReturnType<typeof client.inspectShotVisualsV33>>;
      if (!isCurrentStudioSession(session, projectId) || currentKey.current !== requestKey) return;
      if (res.ok) {
        const effectiveDigest = res.inputDigest || requestDigest;
        setVisualNote({
          key: requestKey,
          inputDigest: effectiveDigest,
          score: res.score ?? null,
          issues: res.issues ?? [],
          summary: res.noteText ?? res.message,
          sampleTimesSec: res.sampleTimesSec ?? [],
        });
        setPersistedReview({
          record: {
            projectId,
            shotId: shot.id,
            inputDigest: effectiveDigest,
            sampleTimesSec: res.sampleTimesSec ?? [],
            trimInSec: res.trimInSec ?? reviewWindow.trimInSec,
            trimOutSec: res.trimOutSec ?? reviewWindow.trimOutSec,
            localOnly: Boolean(res.localOnly),
            providerLabel: res.providerLabel ?? null,
            score: res.score ?? null,
            issues: res.issues ?? [],
            summary: res.noteText ?? res.message,
            checkedAt: res.visualQcReport?.checkedAt ?? new Date().toISOString(),
          },
          isStale: false,
          staleReason: null,
        });
      }
      showToast(res.message);
    } catch (err) {
      if (isCurrentStudioSession(session, projectId) && currentKey.current === requestKey) {
        showToast(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (isCurrentStudioSession(session, projectId) && requestSequence.current === requestId) {
        setBusyKey(null);
      }
    }
  }

  async function prepareVisualReview() {
    const key = currentKey.current;
    const projectId = workspace.project.id;
    const session = studioSessionToken();
    setBusyKey("prepare-vlm");
    try {
      const result = await client.prepareAuxiliaryAction({
        kind: "visual",
        projectId,
        shotId: shot.id,
      });
      if (!isCurrentStudioSession(session, projectId) || key !== currentKey.current) return;
      if (result.ok) {
        setReviewApproval({ preview: result.preview, key });
      } else {
        showToast(result.message);
      }
    } catch (error) {
      if (isCurrentStudioSession(session, projectId)) {
        showToast(error instanceof Error ? error.message : String(error));
      }
    } finally {
      if (isCurrentStudioSession(session, projectId)) setBusyKey(null);
    }
  }

  async function previewSync() {
    const session = studioSessionToken();
    const key = currentKey.current;
    const projectId = workspace.project.id;
    const requestId = ++requestSequence.current;
    setBusyKey("sync");
    try {
      const res = await client.syncShotDurationsToSpeech({
        projectId,
        episodeId: shot.episodeId,
        shotId: shot.id,
        dryRun: true,
      });
      if (!isCurrentStudioSession(session, projectId) || currentKey.current !== key) return;
      const change = res.ok ? res.changes[0] : undefined;
      setSyncPreview(change ? { ...change, updatedAt: shot.updatedAt } : null);
      if (!change) showToast(res.message);
    } catch (err) {
      if (isCurrentStudioSession(session, projectId) && currentKey.current === key) {
        showToast(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (isCurrentStudioSession(session, projectId) && requestSequence.current === requestId) {
        setBusyKey(null);
      }
    }
  }

  async function confirmSync() {
    if (!syncPreview) return;
    const session = studioSessionToken();
    const projectId = workspace.project.id;
    const key = currentKey.current;
    const requestId = ++requestSequence.current;
    setBusyKey("sync");
    try {
      const res = await client.syncShotDurationsToSpeech({
        projectId,
        episodeId: shot.episodeId,
        shotId: shot.id,
        expectedShotUpdatedAt: syncPreview.updatedAt,
        expectedSpeechTakeId: syncPreview.speechTakeId,
        expectedSpeechDurationSec: syncPreview.speechDurationSec,
        expectedVisualTakeId: syncPreview.visualTakeId,
        expectedVisualDurationSec: syncPreview.visualDurationSec,
      });
      if (!isCurrentStudioSession(session, projectId)) return;
      if (res.ok && res.workspace && res.changes.length) {
        const updated = res.workspace.shots.find((item) => item.id === shot.id);
        if (updated) {
          useEditHistoryStore.getState().recordShotPatch({
            projectId,
            prevShot: shot,
            patch: {
              shotId: shot.id,
              durationSec: updated.durationSec,
              trimOutSec: updated.trimOutSec,
            },
            label: "按配音对齐本镜时长",
          });
        }
        useStudioStore.getState().applyIncomingWorkspace(res.workspace);
      }
      if (currentKey.current === key) setSyncPreview(null);
      showToast(res.message);
    } catch (err) {
      if (isCurrentStudioSession(session, projectId)) {
        showToast(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (isCurrentStudioSession(session, projectId) && requestSequence.current === requestId) {
        setBusyKey(null);
      }
    }
  }

  return (
    <div className="rounded-xl bg-[var(--bg-inset)] border border-[var(--border-subtle)] p-2.5 flex flex-col gap-2 text-[11px]">
      <FirstFrameCriticalPanel workspace={workspace} shot={shot} />
      <div className="flex items-center justify-between gap-2">
        <span className="font-semibold text-[var(--text-primary)] inline-flex items-center gap-1">
          <Sparkles className="w-3.5 h-3.5 text-[var(--accent-primary-text)]" />
          v3 精修与质检工具箱
        </span>
        <label className="inline-flex items-center gap-1 text-[10px] text-[var(--text-secondary)] cursor-pointer">
          <input
            type="checkbox"
            data-testid="shot-draft-quality"
            checked={draft}
            onChange={(e) =>
              void editShot({
                shotId: shot.id,
                modelOverride: { ...(shot.modelOverride ?? {}), draftQuality: e.target.checked },
              })
            }
          />
          {omni ? "草稿 360p（取消勾选用 720p）" : "草稿快验（画质见提交前预览）"}
        </label>
      </div>

      {reviewVideoUrl && (
        <div className="border-t border-[var(--border-subtle)] pt-2">
          <button
            type="button"
            className="btn-secondary !py-1 !px-2"
            onClick={() => setReviewPlaybackOpen((open) => !open)}
          >
            {reviewPlaybackOpen ? "收起动作复核" : "原速复核裁后源片"}
          </button>
          {reviewPlaybackOpen && (
            <div className="mt-1 space-y-1">
              <p className="text-[10px] text-[var(--text-secondary)]">
                原速检查关键动作（区间 {reviewWindow.trimInSec.toFixed(2)}–
                {reviewWindow.trimOutSec.toFixed(2)} 秒）；这是裁后的源片，调色和最终混音请在成片中复核。
              </p>
              <video
                key={`${shot.id}:${reviewVideoUrl}:${reviewWindow.trimInSec}:${reviewWindow.trimOutSec}`}
                controls
                preload="metadata"
                className="w-full rounded"
                src={reviewVideoUrl}
                onLoadedMetadata={(event) => {
                  event.currentTarget.currentTime = reviewWindow.trimInSec;
                }}
                onTimeUpdate={(event) => {
                  const video = event.currentTarget;
                  if (video.currentTime < reviewWindow.trimInSec) {
                    video.currentTime = reviewWindow.trimInSec;
                  }
                  if (video.currentTime >= reviewWindow.trimOutSec) {
                    video.pause();
                  }
                }}
              />
            </div>
          )}
        </div>
      )}

      {lintIssues.length > 0 && (
        <div className="rounded-md bg-[var(--accent-amber-soft)] border border-[var(--accent-amber-border)] px-2 py-1 text-[10px] text-[var(--accent-amber-text)] flex flex-col gap-0.5">
          {lintIssues.slice(0, 3).map((it, idx) => (
            <div key={idx} className="inline-flex items-start gap-1">
              <AlertTriangle className="w-3 h-3 shrink-0 mt-0.5" />
              <span>{it.message}</span>
            </div>
          ))}
        </div>
      )}

      <div className="grid grid-cols-2 gap-1.5">
        <button
          type="button"
          disabled={busyKey !== null}
          onClick={() => void handleVisualReview()}
          className="btn-secondary !py-1 !px-2 justify-start"
        >
          <Eye className="w-3 h-3 shrink-0" /> {busyKey === "vlm" ? "初筛中…" : "本地视觉初筛"}
        </button>
        <button
          type="button"
          disabled={busyKey !== null}
          onClick={() => void prepareVisualReview()}
          className="btn-secondary !py-1 !px-2 justify-start"
        >
          <Eye className="w-3 h-3 shrink-0" /> {busyKey === "prepare-vlm" ? "准备中…" : "联网视觉审片"}
        </button>
        <button
          type="button"
          disabled={busyKey !== null || !firstFrameUrl}
          onClick={() => setInpaintOpen(true)}
          className="btn-secondary !py-1 !px-2 justify-start"
        >
          <Paintbrush className="w-3 h-3 shrink-0" /> 蒙版局部重绘
        </button>
        <button
          type="button"
          disabled={busyKey !== null}
          onClick={() =>
            void runAction("cm", () =>
              client.applyColorMatch({ projectId: workspace.project.id, shotId: shot.id }),
            )
          }
          className="btn-secondary !py-1 !px-2 justify-start"
        >
          <Palette className="w-3 h-3 shrink-0" /> {busyKey === "cm" ? "校色中…" : "同场主镜校色"}
        </button>
        <button
          type="button"
          disabled={busyKey !== null}
          onClick={() =>
            void runAction("lip", () =>
              client.runLipSyncJob({ projectId: workspace.project.id, shotId: shot.id }),
            )
          }
          className="btn-secondary !py-1 !px-2 justify-start"
        >
          <Wand2 className="w-3 h-3 shrink-0" /> {busyKey === "lip" ? "同步中…" : "Lip-Sync 对口型"}
        </button>
        <button
          type="button"
          disabled={busyKey !== null}
          onClick={() =>
            void runAction("sts", () =>
              client.runStsVoiceSwap({ projectId: workspace.project.id, shotId: shot.id }),
            )
          }
          className="btn-secondary !py-1 !px-2 justify-start"
        >
          <AudioLines className="w-3 h-3 shrink-0" /> {busyKey === "sts" ? "换声中…" : "STS 原声换音色"}
        </button>
        <button
          type="button"
          disabled={busyKey !== null}
          onClick={() => void previewSync()}
          className="btn-secondary !py-1 !px-2 justify-start"
        >
          <AudioLines className="w-3 h-3 shrink-0" />{" "}
          {busyKey === "sync" ? "计算中…" : "预览本镜音频对齐"}
        </button>
      </div>

      {reviewApproval && (
        <div className="space-y-1.5">
          <p className="text-[10px] text-[var(--text-secondary)]">
            当前审片选版：
            {visualTake ? `${visualTake.id} · 摘要 ${visualTake.mediaSha256 ?? "未知"}` : "未知"}；
            当前选中首帧：
            {firstFrameTake
              ? `${firstFrameTake.id} · 摘要 ${firstFrameTake.mediaSha256 ?? "未知"}`
              : "无"}
            。首帧与上镜出帧仅用于本地初筛，实际上传内容以以下清单为准。
          </p>
          <p className="text-[10px] text-[var(--text-muted)]">
            本次不会直接发送 3D 场景或轨迹；服务是否实际理解所发送的抽帧仍需验证。
          </p>
          <AuxiliaryApprovalCard
            preview={reviewApproval.preview}
            disabled={busyKey !== null || reviewApproval.key !== visualKey}
            onCancel={() => setReviewApproval(null)}
            onConfirm={() => {
              const id = reviewApproval.preview.approvalId;
              setReviewApproval(null);
              void handleVisualReview(id);
            }}
          />
        </div>
      )}

      {syncPreview && (
        <div className="border rounded-md p-2" role="status">
          本镜时长 {syncPreview.oldDurationSec}s → {syncPreview.newDurationSec}s
          {syncPreview.autoTrimmedOutSec !== undefined
            ? `，出点 → ${syncPreview.autoTrimmedOutSec}s`
            : ""}
          <button
            type="button"
            disabled={busyKey !== null}
            onClick={() => void confirmSync()}
            className="btn-secondary ml-2"
          >
            确认对齐本镜
          </button>
          <button type="button" onClick={() => setSyncPreview(null)} className="btn-secondary ml-2">
            取消
          </button>
        </div>
      )}

      <div className="flex items-center gap-1.5 pt-1 border-t border-[var(--border-subtle)] text-[10px]">
        <Scissors className="w-3 h-3 text-[var(--text-muted)] shrink-0" />
        <span className="text-[var(--text-secondary)] shrink-0">局部补拍</span>
        <input
          type="number"
          step={0.1}
          min={0}
          max={shot.durationSec}
          value={retakeIn}
          onChange={(e) => setRetakeIn(Number(e.target.value))}
          className="aivora-input w-12 !py-0.5 !px-1 !text-[10px] tabular-nums"
        />
        <span>–</span>
        <input
          type="number"
          step={0.1}
          min={0.2}
          max={shot.durationSec}
          value={retakeOut}
          onChange={(e) => setRetakeOut(Number(e.target.value))}
          className="aivora-input w-12 !py-0.5 !px-1 !text-[10px] tabular-nums"
        />
        <span className="text-[var(--text-muted)]">s</span>
        <button
          type="button"
          disabled={busyKey !== null}
          onClick={() =>
            void runAction("retake", () =>
              client.retakeVideoSegment({
                projectId: workspace.project.id,
                shotId: shot.id,
                inSec: retakeIn,
                outSec: retakeOut,
              }),
            )
          }
          className="btn-secondary !py-0.5 !px-1.5 ml-auto"
        >
          选择片段替换
        </button>
      </div>

      {activeReviewNote && (
        <div
          data-testid="shot-visual-review-card"
          className={`rounded-md border px-2 py-1.5 text-[10px] flex flex-col gap-1 ${
            activeReviewNote.stale
              ? "bg-[var(--accent-amber-soft)] border-[var(--accent-amber-border)] text-[var(--accent-amber-ink)]"
              : "bg-[var(--bg-surface)] border-[var(--border-subtle)] text-[var(--text-secondary)]"
          }`}
        >
          {activeReviewNote.stale && (
            <div
              data-testid="shot-visual-review-stale"
              className="inline-flex items-center gap-1 font-semibold text-[var(--accent-amber-text)]"
            >
              <AlertTriangle className="w-3 h-3 shrink-0" />
              <span>已过期 · {activeReviewNote.staleReason}</span>
            </div>
          )}
          <div className="font-medium text-[var(--text-primary)]">
            {activeReviewNote.stale ? "【已过期】" : ""}审片评分：{activeReviewNote.score ?? "—"} ·{" "}
            {activeReviewNote.summary}
          </div>
          {activeReviewNote.sampleTimesSec.length > 0 && (
            <div>
              计划抽样源时间：
              {activeReviewNote.sampleTimesSec.map((time) => `${time.toFixed(2)}秒`).join("、")}
              ；实际帧号及成片映射待核验。
            </div>
          )}
          {activeReviewNote.issues.map((item, i) => (
            <div key={i} className="text-[var(--accent-amber-text)]">
              • {item}
            </div>
          ))}
        </div>
      )}

      <MaskInpaintModal
        open={inpaintOpen}
        imageUrl={firstFrameUrl}
        shotTitle={shot.title}
        onClose={() => setInpaintOpen(false)}
        onSubmit={async (maskPngDataUrl, prompt) => {
          await runAction("inpaint", () =>
            client.inpaintFirstFrame({
              projectId: workspace.project.id,
              shotId: shot.id,
              maskPngDataUrl,
              prompt,
            }),
          );
        }}
      />
    </div>
  );
}
