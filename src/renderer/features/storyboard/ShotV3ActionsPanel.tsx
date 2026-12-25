import { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, AudioLines, Eye, Paintbrush, Palette, Scissors, Sparkles, Wand2 } from "lucide-react";
import { runZeroTokenContinuityLint } from "@shared/continuity-linter";
import { usesOmniVideo, videoQuality } from "@shared/video-quality";
import { resolveActiveVisualTake, resolveConfirmedFirstFrameTake, resolveShotTrimWindow } from "@shared/media-selection";
import type { ProjectWorkspace, Shot } from "@shared/types/domain";
import { getDesktopClient } from "../../lib/desktop-client";
import { isCurrentStudioSession, studioSessionToken, useStudioStore } from "../../store/useStudioStore";
import { useEditHistoryStore } from "../../store/useEditHistoryStore";
import { MaskInpaintModal } from "./MaskInpaintModal";
import { FirstFrameCriticalPanel } from "./FirstFrameCriticalPanel";
import { AuxiliaryApprovalCard } from "../../components/AuxiliaryApprovalCard";
import type { AuxiliaryActionPreview } from "@shared/types/auxiliary-approval";

export function ShotV3ActionsPanel({ workspace, shot }: { workspace: ProjectWorkspace; shot: Shot }) {
  const showToast = useStudioStore((s) => s.showToast);
  const editShot = useStudioStore((s) => s.editShot);
  const omni = useStudioStore((s) => usesOmniVideo(s.modelCenter, shot.modelOverride?.video));
  const draft = videoQuality(omni, shot.modelOverride?.draftQuality) === "draft";
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [visualNote, setVisualNote] = useState<{ key: string; score: number | null; issues: string[]; summary: string; sampleTimesSec: number[] } | null>(null);
  const [inpaintOpen, setInpaintOpen] = useState(false);
  const [reviewPlaybackOpen, setReviewPlaybackOpen] = useState(false);
  const [reviewApproval, setReviewApproval] = useState<{ preview: AuxiliaryActionPreview; key: string } | null>(null);
  const [syncPreview, setSyncPreview] = useState<{ oldDurationSec: number; newDurationSec: number; autoTrimmedOutSec?: number; speechTakeId: string; speechDurationSec: number; visualTakeId: string | null; visualDurationSec: number | null; updatedAt: string } | null>(null);
  const [retakeIn, setRetakeIn] = useState(0);
  const [retakeOut, setRetakeOut] = useState(Math.min(shot.durationSec, 1.5));
  const visualKey = JSON.stringify([workspace.project.id, shot, workspace.takes.filter((take) => take.shotId === shot.id), workspace.assets]);
  const currentKey = useRef(visualKey);
  const requestSequence = useRef(0);
  currentKey.current = visualKey;
  useEffect(() => {
    requestSequence.current += 1;
    setVisualNote(null); setBusyKey(null); setInpaintOpen(false); setReviewPlaybackOpen(false); setReviewApproval(null);
    setSyncPreview(null);
    setRetakeIn(0); setRetakeOut(Math.min(shot.durationSec, 1.5));
  }, [workspace.project.id, shot.id]);

  const epShots = useMemo(
    () => workspace.shots.filter((s) => s.episodeId === shot.episodeId).sort((a, b) => a.orderIndex - b.orderIndex),
    [workspace.shots, shot.episodeId],
  );
  const lintIssues = useMemo(
    () => runZeroTokenContinuityLint({ shots: epShots, stylePreset: workspace.project.stylePreset }).filter((i) => i.shotId === shot.id),
    [epShots, workspace.project.stylePreset, shot.id],
  );

  const client = getDesktopClient();
  const firstFrameTake = resolveConfirmedFirstFrameTake(shot, workspace.takes);
  const firstFrameUrl = firstFrameTake ? client.mediaUrl(workspace.project.id, firstFrameTake.mediaPath) : null;
  const visualTake = resolveActiveVisualTake(shot, workspace.takes);
  const reviewVideoUrl = visualTake?.kind === "video" ? client.mediaUrl(workspace.project.id, visualTake.mediaPath) : null;
  const reviewWindow = resolveShotTrimWindow(shot);

  async function runAction(key: string, fn: () => Promise<{ ok: boolean; workspace?: ProjectWorkspace; message: string }>) {
    const session = studioSessionToken(), projectId = workspace.project.id, requestId = ++requestSequence.current;
    setBusyKey(key);
    try {
      const res = await fn();
      if (!isCurrentStudioSession(session, projectId)) return;
      if (res.ok && res.workspace) useStudioStore.getState().applyIncomingWorkspace(res.workspace);
      showToast(res.message);
    } catch (err) {
      if (isCurrentStudioSession(session, projectId)) showToast(err instanceof Error ? err.message : String(err));
    } finally {
      if (isCurrentStudioSession(session, projectId) && requestSequence.current === requestId) setBusyKey(null);
    }
  }

  async function handleVisualReview(approvalId?: string) {
    const session = studioSessionToken(), projectId = workspace.project.id, requestKey = currentKey.current, requestId = ++requestSequence.current;
    setBusyKey("vlm");
    try {
      const res = await client.inspectShotVisuals({ projectId: workspace.project.id, shotId: shot.id, approvalId });
      if (!isCurrentStudioSession(session, projectId) || currentKey.current !== requestKey) return;
      if (res.ok) {
        setVisualNote({ key: requestKey, score: res.score ?? null, issues: res.issues ?? [], summary: res.noteText ?? res.message, sampleTimesSec: res.sampleTimesSec ?? [] });
      }
      showToast(res.message);
    } catch (err) {
      if (isCurrentStudioSession(session, projectId) && currentKey.current === requestKey) showToast(err instanceof Error ? err.message : String(err));
    } finally {
      if (isCurrentStudioSession(session, projectId) && requestSequence.current === requestId) setBusyKey(null);
    }
  }

  async function prepareVisualReview() {
    const key = currentKey.current, projectId = workspace.project.id, session = studioSessionToken();
    setBusyKey("prepare-vlm");
    try {
      const result = await client.prepareAuxiliaryAction({ kind: "visual", projectId, shotId: shot.id });
      if (!isCurrentStudioSession(session, projectId) || key !== currentKey.current) return;
      if (result.ok) setReviewApproval({ preview: result.preview, key }); else showToast(result.message);
    } catch (error) { if (isCurrentStudioSession(session, projectId)) showToast(error instanceof Error ? error.message : String(error)); }
    finally { if (isCurrentStudioSession(session, projectId)) setBusyKey(null); }
  }

  async function previewSync() {
    const session = studioSessionToken(), key = currentKey.current, projectId = workspace.project.id, requestId = ++requestSequence.current;
    setBusyKey("sync");
    try {
      const res = await client.syncShotDurationsToSpeech({ projectId, episodeId: shot.episodeId, shotId: shot.id, dryRun: true });
      if (!isCurrentStudioSession(session, projectId) || key !== currentKey.current) return;
      const change = res.changes[0];
      setSyncPreview(change ? { ...change, updatedAt: shot.updatedAt } : null);
      if (!change) showToast(res.message);
    } catch (err) { if (isCurrentStudioSession(session, projectId)) showToast(err instanceof Error ? err.message : String(err)); }
    finally { if (isCurrentStudioSession(session, projectId) && requestSequence.current === requestId) setBusyKey(null); }
  }

  async function confirmSync() {
    if (!syncPreview) return;
    const session = studioSessionToken(), projectId = workspace.project.id, key = currentKey.current, requestId = ++requestSequence.current;
    setBusyKey("sync");
    try {
      const res = await client.syncShotDurationsToSpeech({ projectId, episodeId: shot.episodeId, shotId: shot.id,
        expectedShotUpdatedAt: syncPreview.updatedAt, expectedSpeechTakeId: syncPreview.speechTakeId, expectedSpeechDurationSec: syncPreview.speechDurationSec, expectedVisualTakeId: syncPreview.visualTakeId, expectedVisualDurationSec: syncPreview.visualDurationSec });
      if (!isCurrentStudioSession(session, projectId)) return;
      if (res.ok && res.workspace && res.changes.length) {
        const updated = res.workspace.shots.find((item) => item.id === shot.id);
        if (updated) useEditHistoryStore.getState().recordShotPatch({ projectId, prevShot: shot, patch: { shotId: shot.id, durationSec: updated.durationSec, trimOutSec: updated.trimOutSec }, label: "按配音对齐本镜时长" });
        useStudioStore.getState().applyIncomingWorkspace(res.workspace);
      }
      if (currentKey.current === key) setSyncPreview(null);
      showToast(res.message);
    } catch (err) { if (isCurrentStudioSession(session, projectId)) showToast(err instanceof Error ? err.message : String(err)); }
    finally { if (isCurrentStudioSession(session, projectId) && requestSequence.current === requestId) setBusyKey(null); }
  }

  return (
    <div className="rounded-xl bg-[var(--bg-inset)] border border-[var(--border-subtle)] p-2.5 flex flex-col gap-2 text-[11px]">
      <div className="flex items-center justify-between gap-2">
        <span className="font-semibold text-[var(--text-primary)] inline-flex items-center gap-1">
          <Sparkles className="w-3.5 h-3.5 text-[var(--accent-primary-text)]" />
          精修与质检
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
          <button type="button" className="btn-secondary !py-1 !px-2" onClick={() => setReviewPlaybackOpen((open) => !open)}>
            {reviewPlaybackOpen ? "收起动作复核" : "原速复核裁后源片"}
          </button>
          {reviewPlaybackOpen && (
            <div className="mt-1 space-y-1">
              <p className="text-[var(--text-secondary)]">原速检查关键动作；这是裁后的源片，调色和最终混音请在成片中复核。</p>
              <video key={`${shot.id}:${reviewVideoUrl}:${reviewWindow.trimInSec}:${reviewWindow.trimOutSec}`} controls preload="metadata" className="w-full" src={reviewVideoUrl}
                onLoadedMetadata={(event) => { event.currentTarget.currentTime = reviewWindow.trimInSec; }}
                onTimeUpdate={(event) => {
                  const video = event.currentTarget;
                  if (video.currentTime < reviewWindow.trimInSec) video.currentTime = reviewWindow.trimInSec;
                  if (video.currentTime >= reviewWindow.trimOutSec) video.pause();
                }} />
            </div>
          )}
        </div>
      )}
      <FirstFrameCriticalPanel workspace={workspace} shot={shot} />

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
        <button type="button" disabled={busyKey !== null} onClick={() => void handleVisualReview()} className="btn-secondary !py-1 !px-2 justify-start">
          <Eye className="w-3 h-3 shrink-0" /> {busyKey === "vlm" ? "初筛中…" : "本地视觉初筛"}
        </button>
        <button type="button" disabled={busyKey !== null} onClick={() => void prepareVisualReview()} className="btn-secondary !py-1 !px-2 justify-start">联网视觉审片</button>
        <button type="button" disabled={busyKey !== null || !firstFrameUrl} onClick={() => setInpaintOpen(true)} className="btn-secondary !py-1 !px-2 justify-start">
          <Paintbrush className="w-3 h-3 shrink-0" /> 蒙版局部重绘
        </button>
        <button type="button" disabled={busyKey !== null} onClick={() => void runAction("cm", () => client.applyColorMatch({ projectId: workspace.project.id, shotId: shot.id }))} className="btn-secondary !py-1 !px-2 justify-start">
          <Palette className="w-3 h-3 shrink-0" /> {busyKey === "cm" ? "校色中…" : "同场主镜校色"}
        </button>
        <button type="button" disabled={busyKey !== null} onClick={() => void runAction("lip", () => client.runLipSyncJob({ projectId: workspace.project.id, shotId: shot.id }))} className="btn-secondary !py-1 !px-2 justify-start">
          <Wand2 className="w-3 h-3 shrink-0" /> {busyKey === "lip" ? "同步中…" : "Lip-Sync 对口型"}
        </button>
        <button type="button" disabled={busyKey !== null} onClick={() => void runAction("sts", () => client.runStsVoiceSwap({ projectId: workspace.project.id, shotId: shot.id }))} className="btn-secondary !py-1 !px-2 justify-start">
          <AudioLines className="w-3 h-3 shrink-0" /> {busyKey === "sts" ? "换声中…" : "STS 原声换音色"}
        </button>
        <button type="button" disabled={busyKey !== null} onClick={() => void previewSync()} className="btn-secondary !py-1 !px-2 justify-start">
          <AudioLines className="w-3 h-3 shrink-0" /> {busyKey === "sync" ? "计算中…" : "预览本镜音频对齐"}
        </button>
      </div>
      {reviewApproval && <div>
        <p className="text-xs">当前审片选版：{visualTake ? `${visualTake.id} · 摘要 ${visualTake.mediaSha256 ?? "未知"}` : "未知"}；当前选中首帧：{firstFrameTake ? `${firstFrameTake.id} · 摘要 ${firstFrameTake.mediaSha256 ?? "未知"}` : "无"}。首帧与上镜出帧仅可能用于本地初筛，是否上传以以下清单为准。</p>
        <p className="text-xs">本次不会直接发送 3D 场景或轨迹；服务是否实际理解所发送的抽帧仍需验证。</p>
        <AuxiliaryApprovalCard preview={reviewApproval.preview} disabled={busyKey !== null || reviewApproval.key !== visualKey} onCancel={() => setReviewApproval(null)} onConfirm={() => { const id = reviewApproval.preview.approvalId; setReviewApproval(null); void handleVisualReview(id); }} />
      </div>}

      {syncPreview && <div className="border rounded-md p-2" role="status">本镜时长 {syncPreview.oldDurationSec}s → {syncPreview.newDurationSec}s{syncPreview.autoTrimmedOutSec !== undefined ? `，出点 → ${syncPreview.autoTrimmedOutSec}s` : ""}
        <button type="button" disabled={busyKey !== null} onClick={() => void confirmSync()} className="btn-secondary ml-2">确认对齐本镜</button>
        <button type="button" onClick={() => setSyncPreview(null)} className="btn-secondary ml-2">取消</button>
      </div>}

      <div className="flex items-center gap-1.5 pt-1 border-t border-[var(--border-subtle)] text-[10px]">
        <Scissors className="w-3 h-3 text-[var(--text-muted)] shrink-0" />
        <span className="text-[var(--text-secondary)] shrink-0">局部补拍</span>
        <input type="number" step={0.1} min={0} max={shot.durationSec} value={retakeIn} onChange={(e) => setRetakeIn(Number(e.target.value))} className="aivora-input w-12 !py-0.5 !px-1 !text-[10px] tabular-nums" />
        <span>–</span>
        <input type="number" step={0.1} min={0.2} max={shot.durationSec} value={retakeOut} onChange={(e) => setRetakeOut(Number(e.target.value))} className="aivora-input w-12 !py-0.5 !px-1 !text-[10px] tabular-nums" />
        <span className="text-[var(--text-muted)]">s</span>
        <button
          type="button"
          disabled={busyKey !== null}
          onClick={() => void runAction("retake", () => client.retakeVideoSegment({ projectId: workspace.project.id, shotId: shot.id, inSec: retakeIn, outSec: retakeOut }))}
          className="btn-secondary !py-0.5 !px-1.5 ml-auto"
        >
          选择片段替换
        </button>
      </div>

      {visualNote && visualNote.key === visualKey && (
        <div className="rounded-md bg-[var(--bg-surface)] border border-[var(--border-subtle)] px-2 py-1.5 text-[10px] text-[var(--text-secondary)] flex flex-col gap-0.5">
          <div className="font-medium text-[var(--text-primary)]">
            审片评分：{visualNote.score ?? "—"} · {visualNote.summary}
          </div>
          {visualNote.sampleTimesSec.length > 0 && <div>计划抽样源时间：{visualNote.sampleTimesSec.map((time) => `${time.toFixed(2)}秒`).join("、")}；实际帧号及成片映射待核验。</div>}
          {visualNote.issues.map((item, i) => (
            <div key={i} className="text-[var(--accent-amber-text)]">• {item}</div>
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
            client.inpaintFirstFrame({ projectId: workspace.project.id, shotId: shot.id, maskPngDataUrl, prompt }),
          );
        }}
      />
    </div>
  );
}
