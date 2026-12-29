import { captureWorkspaceReply } from "../../store/studio-session";
import { useEffect, useRef, useState } from "react";
import { AlertTriangle, Clapperboard, Loader2, RefreshCw, X } from "lucide-react";
import {
  computePerformanceSheetDependencyDigest,
  evaluatePerformanceSheetState,
  compilePerformanceSheetPrompt,
} from "@shared/performance-sheet";
import { buildShotEndFramePrompt } from "@shared/prompt-compiler";
import type { Shot } from "@shared/types/domain";
import {
  recommendPerformanceProfile,
  type PerformanceProfile,
  type ShotPerformanceBeat,
  type ShotPerformanceSheet,
} from "@shared/types/performance-sheet";
import { getDesktopClient } from "../../lib/desktop-client";
import { useAiGenerationStore } from "../../store/useAiGenerationStore";
import { flushPendingSaves, studioSessionToken, useStudioStore } from "../../store/useStudioStore";
import {
  isPerformanceSheetProposalStale,
  markPerformanceSheetDraftDirty,
  persistPerformanceSheetHonest,
} from "./performance-sheet-draft-state";
import { PerformanceProfileStrip, ShotPerformanceSheetFields } from "./ShotPerformanceSheetFields";
import { ShotPerformanceSheetFooter } from "./ShotPerformanceSheetFooter";

export function ShotPerformanceSheetBox(props: {
  currentShot: Shot;
  open: boolean;
  onClose: () => void;
}) {
  const reply = captureWorkspaceReply();
  const { currentShot, open, onClose } = props;
  const workspace = useStudioStore((s) => s.workspace);
  const editShot = useStudioStore((s) => s.editShot);
  const showToast = useStudioStore((s) => s.showToast);
  const openGenerationConfirm = useAiGenerationStore((s) => s.openGenerationConfirm);
  const openEndFrameConfirm = useAiGenerationStore((s) => s.openEndFrameConfirm);

  const recommendedProfile = recommendPerformanceProfile(currentShot);
  const [selectedProfile, setSelectedProfile] = useState<PerformanceProfile>(
    currentShot.performanceSheet?.profile ?? recommendedProfile,
  );
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [draft, setDraft] = useState<ShotPerformanceSheet | null>(null);
  const [dirty, setDirty] = useState(false);
  const [copiedMode, setCopiedMode] = useState<string | null>(null);

  const session = studioSessionToken();
  const sheetBase = useRef(currentShot.performanceSheet ?? null);
  const draftOwner = useRef({ session, shotId: currentShot.id });
  const genSeqRef = useRef(0);
  const activeShotIdRef = useRef(currentShot.id);
  const currentDigest = workspace ? computePerformanceSheetDependencyDigest(workspace, currentShot) : "";
  const activeDigestRef = useRef(currentDigest);
  const mountedRef = useRef(true);
  activeShotIdRef.current = currentShot.id;
  activeDigestRef.current = currentDigest;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!copiedMode) return;
    const timer = setTimeout(() => setCopiedMode(null), 2000);
    return () => clearTimeout(timer);
  }, [copiedMode]);

  useEffect(() => {
    // Polling can replace the persisted object while a local draft is open.
    // Never drop the dirty guard or overwrite that draft on a same-shot refresh.
    if (dirty && draftOwner.current.session === session && draftOwner.current.shotId === currentShot.id) return;
    draftOwner.current = { session, shotId: currentShot.id };
    sheetBase.current = currentShot.performanceSheet ?? null;
    setDraft(currentShot.performanceSheet ?? null);
    setSelectedProfile(currentShot.performanceSheet?.profile ?? recommendPerformanceProfile(currentShot));
    setDirty(false);
    setLoading(false);
    genSeqRef.current += 1;
  }, [session, currentShot.id, currentShot.performanceSheet]);

  useEffect(() => {
    markPerformanceSheetDraftDirty(currentShot.id, dirty || saving || loading);
    return () => markPerformanceSheetDraftDirty(currentShot.id, false);
  }, [currentShot.id, dirty, saving, loading]);

  if (!open || !workspace) return null;

  const client = getDesktopClient();
  const reviewState = evaluatePerformanceSheetState(workspace, currentShot);
  const isPersistedStale = reviewState.status === "needs_review" && !dirty;
  const hasSavedSheet = Boolean(currentShot.performanceSheet);

  const mismatch = JSON.stringify(sheetBase.current) !== JSON.stringify(currentShot.performanceSheet ?? null);

  async function handleGenerate(profileOverride?: PerformanceProfile) {
    if (!workspace) return;
    const saved = await flushPendingSaves();
    if (!saved) {
      showToast("本地保存失败，请先重试保存后再生成表演单");
      return;
    }
    if (!reply.active() || mismatch || activeShotIdRef.current !== currentShot.id) {
      showToast("镜头或表演单已变化，请先核对本镜当前版。"); return;
    }
    const targetProfile = profileOverride ?? selectedProfile;
    const reqSeq = ++genSeqRef.current;
    const reqShotId = currentShot.id;
    const reqDigest = computePerformanceSheetDependencyDigest(workspace, currentShot);
    setLoading(true);
    try {
      const res = await client.proposePerformanceSheet({
        projectId: workspace.project.id,
        shotId: reqShotId,
        profile: targetProfile,
      });
      if (
        isPerformanceSheetProposalStale({
          requestSeq: reqSeq,
          latestSeq: genSeqRef.current,
          requestShotId: reqShotId,
          currentShotId: activeShotIdRef.current,
          requestDigest: reqDigest,
          currentDigest: activeDigestRef.current,
        })
      ) {
        showToast("原镜头已切换或内容已变动，已忽略迟到的表演单结果");
        return;
      }
      if (res.ok && res.sheet) {
        setDraft(res.sheet);
        setSelectedProfile(res.sheet.profile ?? targetProfile);
        setDirty(true);
        showToast(res.message);
      } else {
        showToast(res.message || "生成表演单失败");
      }
    } catch (err) {
      if (genSeqRef.current === reqSeq && activeShotIdRef.current === reqShotId) {
        showToast(err instanceof Error ? err.message : "生成表演单失败");
      }
    } finally {
      if (genSeqRef.current === reqSeq) setLoading(false);
    }
  }

  function updateDraft(patch: Partial<ShotPerformanceSheet>) {
    if (!draft) return;
    setDraft({ ...draft, ...patch });
    setDirty(true);
  }

  function updateBeat(index: number, patch: Partial<ShotPerformanceBeat>) {
    if (!draft) return;
    const next = draft.beats.map((b, i) => (i === index ? { ...b, ...patch, order: i + 1 } : b));
    updateDraft({ beats: next });
  }

  function addBeat() {
    if (!draft) return;
    updateDraft({
      beats: [...draft.beats, { order: draft.beats.length + 1, timeRange: "", action: "" }],
    });
  }

  function removeBeat(index: number) {
    if (!draft || draft.beats.length <= 1) return;
    updateDraft({
      beats: draft.beats.filter((_, i) => i !== index).map((b, i) => ({ ...b, order: i + 1 })),
    });
  }

  function buildCleanSheet(src: ShotPerformanceSheet): ShotPerformanceSheet | null {
    const cleanBeats = src.beats
      .map((b, i) => ({ order: i + 1, timeRange: (b.timeRange ?? "").trim(), action: b.action.trim() }))
      .filter((b) => b.action.length > 0);
    if (cleanBeats.length === 0) return null;
    return {
      ...src,
      intent: src.intent.trim(),
      openingState: src.openingState.trim(),
      beats: cleanBeats,
      keepConstraints: src.keepConstraints.map((k) => k.trim()).filter(Boolean),
      endingState: src.endingState.trim(),
      dependencyDigest: computePerformanceSheetDependencyDigest(workspace!, currentShot),
      updatedAt: new Date().toISOString(),
    };
  }

  async function persistSheetToDisk(nextSheet: ShotPerformanceSheet | null, successMsg: string) {
    if (!workspace || saving) return;
    if (mismatch) { showToast("当前版已变更，旧草稿未覆盖。请先复制要保留的内容，再读取当前版。"); return; }
    const targetShotId = currentShot.id;
    const base = sheetBase.current;
    setSaving(true);
    useStudioStore.setState({ saveState: "saving", saveError: null });
    try {
      const res = await persistPerformanceSheetHonest({
        flushPending: flushPendingSaves,
        writeShot: async () => {
          const w = useStudioStore.getState().workspace;
          const live = w?.shots.find(s => s.id === targetShotId && s.episodeId === currentShot.episodeId);
          if (!reply.active() || !w || !live || activeShotIdRef.current !== targetShotId ||
              JSON.stringify(live.performanceSheet ?? null) !== JSON.stringify(base) ||
              computePerformanceSheetDependencyDigest(w, live) !== currentDigest)
            throw new Error("镜头或表演单已变更，请先核对当前版。");
          const patch = {projectId: workspace.project.id, shotId: targetShotId,
            performanceSheet: nextSheet, expectedFields: {performanceSheet: base}};
          return client.updateShot(patch);
        },
      });
      if (!reply.active()) return;
      if (!res.ok) {
        useStudioStore.setState({ saveState: "error", saveError: res.message });
        showToast(res.message, 4600);
        return;
      }
      const persisted = res.shot.performanceSheet ?? null;
      useStudioStore.setState((s) =>
        s.workspace
          ? {
              saveState: "saved",
              saveError: null,
              workspace: {
                ...s.workspace,
                shots: s.workspace.shots.map((sh) =>
                  sh.id === targetShotId ? { ...sh, performanceSheet: persisted } : sh,
                ),
              },
            }
          : { saveState: "saved", saveError: null },
      );
      if (activeShotIdRef.current === targetShotId) {
        sheetBase.current = persisted;
        setDraft(persisted);
        setDirty(false);
      }
      showToast(successMsg);
    } finally {
      setSaving(false);
    }
  }

  function handleAcceptSave() {
    if (!draft) return;
    const cleaned = buildCleanSheet(draft);
    if (!cleaned) {
      showToast("至少需要保留 1 条可见动作节拍");
      return;
    }
    // Strictly persist ONLY performanceSheet — NEVER mutate visualPrompt, scale, cameraMove, durationSec, or refs!
    void persistSheetToDisk(
      cleaned,
      "已保存单镜表演单（未改动原有画面描述、景别、时长与参考素材）",
    );
  }

  function handleConfirmReuseStale() {
    if (!draft) return;
    const cleaned = buildCleanSheet(draft);
    if (!cleaned) return;
    void persistSheetToDisk(cleaned, "已确认继续沿用当前表演单，状态已更新为就绪");
  }

  function handleApplySuggestion() {
    const sug = draft?.suggestions;
    if (!sug) return;
    editShot({
      shotId: currentShot.id,
      ...(sug.scale ? { scale: sug.scale } : {}),
      ...(sug.cameraMove ? { cameraMove: sug.cameraMove } : {}),
      ...(sug.durationSec !== undefined ? { durationSec: sug.durationSec } : {}),
    });
    showToast("已按建议更新镜头参数；若需同步表演单，请确认或重新生成");
  }

  function handleClearSheet() {
    void persistSheetToDisk(null, "已清除本镜表演单（恢复按原画面描述外采）");
  }

  async function writeClipboard(text: string, tag: string): Promise<boolean> {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      return false;
    }
    if (mountedRef.current) setCopiedMode(tag);
    return true;
  }

  async function handleCopyDraftOnly() {
    if (!workspace || !draft) return;
    const cleaned = buildCleanSheet(draft);
    if (!cleaned) {
      showToast("至少需要保留 1 条可见动作节拍");
      return;
    }
    const draftPrompt = compilePerformanceSheetPrompt(workspace, currentShot, cleaned);
    const copied = await writeClipboard(draftPrompt, "draft-copy");
    if (!copied) {
      showToast("剪贴板写入失败，未能复制草稿", 4000);
      return;
    }
    showToast("已复制草稿供编辑，未保存或转交。", 4400);
  }

  async function handleCopyEndFramePrompt() {
    if (!workspace || !draft) return;
    const prompt = buildShotEndFramePrompt(workspace, currentShot, draft.endingState);
    const ok = await writeClipboard(prompt, "end-frame");
    showToast(ok ? "已复制目标尾帧生图提示词（已锁定首帧身份与场次光影）" : "剪贴板写入失败，未能复制尾帧提示词");
  }

  async function handleGenerateEndFrame() {
    if (!workspace) return;
    if (dirty && draft) {
      const cleaned = buildCleanSheet(draft);
      if (cleaned) await persistSheetToDisk(cleaned, "已保存表演单收镜状态，正在准备目标尾帧生成");
    }
    await openEndFrameConfirm(currentShot.id);
  }

  const sug = draft?.suggestions;
  const hasSuggestion = Boolean(
    sug && (sug.scale || sug.cameraMove || sug.durationSec !== undefined || sug.note),
  );

  return (
    <div
      data-testid="performance-sheet-box"
      className="aivora-attention-in rounded-xl bg-[var(--bg-inset)] border border-[var(--border-strong)] p-2.5 flex flex-col gap-2 text-[11px]"
    >
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <div className="flex items-center gap-1.5 min-w-0">
          <Clapperboard className="w-3.5 h-3.5 text-[var(--accent-primary-text)] shrink-0" />
          <span className="font-semibold text-[var(--text-primary)] whitespace-nowrap shrink-0">单镜表演单</span>
          {isPersistedStale ? (
            <span
              data-testid="performance-sheet-stale-badge"
              className="px-1.5 py-0.5 rounded text-[10px] bg-[var(--accent-amber-soft)] text-[var(--accent-amber-text)] font-medium shrink-0"
            >
              待复核
            </span>
          ) : dirty ? (
            <span className="px-1.5 py-0.5 rounded text-[10px] bg-[var(--accent-primary-soft)] text-[var(--accent-primary-text)] shrink-0">
              未保存草稿
            </span>
          ) : hasSavedSheet ? (
            <span
              data-testid="performance-sheet-ready-badge"
              className="px-1.5 py-0.5 rounded text-[10px] bg-[var(--accent-success-soft)] text-[var(--accent-success-text)] shrink-0"
            >
              已采纳
            </span>
          ) : null}
        </div>
        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            data-testid="btn-generate-performance-sheet"
            disabled={loading}
            onClick={() => void handleGenerate()}
            className="btn-secondary h-6 px-2 text-[11px]"
            title="按所选表演档位与当前剧本、描述、时长、景别生成单镜表演单"
          >
            {loading ? <Loader2 className="w-3 h-3 animate-spin" /> : <RefreshCw className="w-3 h-3" />}
            <span>{draft ? "重新生成" : "生成表演单"}</span>
          </button>
          <button
            type="button"
            aria-label="收起表演单"
            onClick={onClose}
            className="aivora-pressable p-0.5 rounded text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      <PerformanceProfileStrip
        selectedProfile={selectedProfile}
        recommendedProfile={recommendedProfile}
        onSelect={(p) => setSelectedProfile(p)}
      />

      {isPersistedStale && (
        <div
          data-testid="performance-sheet-stale-banner"
          className="rounded-lg bg-[var(--accent-amber-soft)] border border-[var(--accent-amber-border)] p-2 flex flex-col gap-1.5 text-[11px] text-[var(--accent-amber-text)]"
        >
          <div className="flex items-start gap-1.5 leading-snug">
            <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
            <span>
              本镜或参考素材已变更，视频生成和 Flow 转交已暂停。请核对节拍后确认继续沿用、重新生成或清除表演单。
            </span>
          </div>
          <div className="flex items-center gap-1.5 flex-wrap">
            <button
              type="button"
              data-testid="btn-confirm-reuse-performance-sheet"
              onClick={handleConfirmReuseStale}
              className="btn-primary h-6 px-2 text-[10px]"
            >
              确认继续沿用
            </button>
          </div>
        </div>
      )}

      {dirty && mismatch && <div role="alert">当前表演单已更新。可复制本地草稿后重新编辑。
        <button type="button" className="btn-secondary" disabled={saving || loading} onClick={() => {
          sheetBase.current = currentShot.performanceSheet ?? null;
          setDraft(sheetBase.current);
          setSelectedProfile(sheetBase.current?.profile ?? recommendedProfile);
          setDirty(false);
        }}>放弃旧草稿，读取当前表演单</button>
      </div>}
      {!draft ? (
        <p className="text-[11px] text-[var(--text-muted)] leading-relaxed">
          表演单记录动作顺序、停顿和收镜状态。保存后，生成视频和转交 Flow 都会使用这些内容。
        </p>
      ) : (
        <div className="flex flex-col gap-2">
          <ShotPerformanceSheetFields
            draft={draft}
            copiedMode={copiedMode}
            onUpdateDraft={updateDraft}
            onUpdateBeat={updateBeat}
            onAddBeat={addBeat}
            onRemoveBeat={removeBeat}
            onCopyEndFramePrompt={() => void handleCopyEndFramePrompt()}
            onGenerateEndFrame={() => void handleGenerateEndFrame()}
          />

          {hasSuggestion && sug && (
            <div className="rounded-lg bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-2 flex items-center justify-between gap-2 text-[10px]">
              <div className="text-[var(--text-secondary)] leading-snug">
                <span className="font-medium text-[var(--text-primary)]">参数建议（未自动改写）：</span>
                {[
                  sug.scale ? `景别 ${sug.scale}` : "",
                  sug.cameraMove ? `运镜 ${sug.cameraMove}` : "",
                  sug.durationSec !== undefined ? `时长 ${sug.durationSec}s` : "",
                  sug.note ?? "",
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </div>
              {(sug.scale || sug.cameraMove || sug.durationSec !== undefined) && (
                <button
                  type="button"
                  data-testid="btn-apply-perf-suggestion"
                  onClick={handleApplySuggestion}
                  className="btn-secondary h-6 px-2 text-[10px] shrink-0"
                >
                  应用建议
                </button>
              )}
            </div>
          )}

          <ShotPerformanceSheetFooter
            dirty={dirty}
            saving={saving}
            hasSavedSheet={hasSavedSheet}
            isPersistedStale={isPersistedStale}
            copiedMode={copiedMode}
            onClear={handleClearSheet}
            onCopyDraft={() => void handleCopyDraftOnly()}
            onReviewFlow={() => void openGenerationConfirm(currentShot.id, "video", undefined, undefined, { flowExportOnly: true })}
            onAcceptSave={handleAcceptSave}
          />
        </div>
      )}
    </div>
  );
}
