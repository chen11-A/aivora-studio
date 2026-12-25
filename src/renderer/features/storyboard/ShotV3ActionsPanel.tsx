import { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, AudioLines, Eye, Paintbrush, Palette, Scissors, Sparkles, Wand2 } from "lucide-react";
import { runZeroTokenContinuityLint } from "@shared/continuity-linter";
import { resolveConfirmedFirstFrameTake } from "@shared/media-selection";
import type { ProjectWorkspace, Shot } from "@shared/types/domain";
import { getDesktopClient } from "../../lib/desktop-client";
import { isCurrentStudioSession, studioSessionToken, useStudioStore } from "../../store/useStudioStore";
import { useEditHistoryStore } from "../../store/useEditHistoryStore";
import { MaskInpaintModal } from "./MaskInpaintModal";

export function ShotV3ActionsPanel({ workspace, shot }: { workspace: ProjectWorkspace; shot: Shot }) {
  const showToast = useStudioStore((s) => s.showToast);
  const editShot = useStudioStore((s) => s.editShot);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [visualNote, setVisualNote] = useState<{ key: string; score: number | null; issues: string[]; summary: string } | null>(null);
  const [inpaintOpen, setInpaintOpen] = useState(false);
  const [syncPreview, setSyncPreview] = useState<{ oldDurationSec: number; newDurationSec: number; autoTrimmedOutSec?: number; speechTakeId: string; speechDurationSec: number; visualTakeId: string | null; visualDurationSec: number | null; updatedAt: string } | null>(null);
  const [retakeIn, setRetakeIn] = useState(0);
  const [retakeOut, setRetakeOut] = useState(Math.min(shot.durationSec, 1.5));
  const visualKey = JSON.stringify([workspace.project.id, shot, workspace.takes.filter((take) => take.shotId === shot.id), workspace.assets]);
  const currentKey = useRef(visualKey);
  const requestSequence = useRef(0);
  currentKey.current = visualKey;
  useEffect(() => {
    requestSequence.current += 1;
    setVisualNote(null); setBusyKey(null); setInpaintOpen(false); setSyncPreview(null);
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

  async function handleVisualReview() {
    const session = studioSessionToken(), projectId = workspace.project.id, requestKey = currentKey.current, requestId = ++requestSequence.current;
    setBusyKey("vlm");
    try {
      const res = await client.inspectShotVisuals({ projectId: workspace.project.id, shotId: shot.id });
      if (!isCurrentStudioSession(session, projectId) || currentKey.current !== requestKey) return;
      if (res.ok) {
        setVisualNote({ key: requestKey, score: res.score ?? null, issues: res.issues ?? [], summary: res.noteText ?? res.message });
      }
      showToast(res.message);
    } catch (err) {
      if (isCurrentStudioSession(session, projectId) && currentKey.current === requestKey) showToast(err instanceof Error ? err.message : String(err));
    } finally {
      if (isCurrentStudioSession(session, projectId) && requestSequence.current === requestId) setBusyKey(null);
    }
  }

  async function previewSync() {
    const session = studioSessionToken(), key = currentKey.current, projectId = workspace.project.id, requestId = ++requestSequence.current;
    setBusyKey("sync");
    try {
      const res = await client.syncShotDurationsToSpeech({ projectId, episodeId: shot.episodeId, shotId: shot.id, dryRun: true });
      if (!isCurrentStudioSession(session, projectId) || currentKey.current !== key) return;
      const change = res.ok ? res.changes[0] : undefined;
      setSyncPreview(change ? { ...change, updatedAt: shot.updatedAt } : null);
      if (!change) showToast(res.message);
    } catch (err) { if (isCurrentStudioSession(session, projectId) && currentKey.current === key) showToast(err instanceof Error ? err.message : String(err)); }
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
          v3 精修与质检工具箱
        </span>
        <label className="inline-flex items-center gap-1 text-[10px] text-[var(--text-secondary)] cursor-pointer">
          <input
            type="checkbox"
            checked={Boolean(shot.modelOverride?.draftQuality)}
            onChange={(e) =>
              void editShot({
                shotId: shot.id,
                modelOverride: { ...(shot.modelOverride ?? {}), draftQuality: e.target.checked },
              })
            }
          />
          480p 草稿快验
        </label>
      </div>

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
