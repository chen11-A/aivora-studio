import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, CheckCircle2, ExternalLink, Film, FolderOpen, FolderSearch, Loader2, Scissors, Sparkles, Upload, X } from "lucide-react";
import { resolveShotEffectiveZone } from "@shared/continuity-validator";
import { isVideoMediaPath, resolveActiveVisualTake } from "@shared/media-selection";
import { compileSeamContinuationPrompt, detectPromptContradictions, resolveSeamHandoffCompatibility } from "@shared/seam-continuation-planner";
import type { ProjectWorkspace } from "@shared/types/domain";
import type { SeamAnalysisResult, SeamContinuationCandidate, SeamFrameReview, SeamHandoffTarget, SeamRepairPlacement, SeamRepairStrategy } from "@shared/types/seam-continuation";
import { getDesktopClient } from "../../lib/desktop-client";
import { flushPendingSaves } from "../../store/useStudioStore";
import { SeamCandidateComparePanel } from "./SeamCandidateComparePanel";

const STRATEGIES: Array<{ id: Exclude<SeamRepairStrategy, "trim_only">; label: string; desc: string }> = [
  { id: "extend_tail", label: "同机位尾段续拍", desc: "拿上镜实际采用尾段/首尾帧，沿着动作自然续演" },
  { id: "new_angle", label: "换机位续接", desc: "保持站位、视线与道具，用多参考重拍反打/反应镜头" },
  { id: "insert_bridge", label: "插入补拍过渡镜", desc: "漏拍递钥匙/走位等关键拍时，补一条短动态镜接入" },
];
const PLACEMENTS: Array<{ id: SeamRepairPlacement; label: string }> = [
  { id: "replace_next", label: "替换后镜候选（零挪动）" },
  { id: "replace_prev", label: "替换前镜候选（零挪动）" },
  { id: "insert_between", label: "插入中间过渡镜" },
];
const FLOW_MODES: Array<{ id: Exclude<SeamHandoffTarget, "api">; label: string }> = [
  { id: "flow_ingredients", label: "Ingredients · 多参考图" },
  { id: "flow_frames", label: "Frames · 首尾帧" },
  { id: "flow_extend", label: "Extend · 尾段续拍" },
];

export function SeamContinuationModal(props: {
  workspace: ProjectWorkspace; episodeId: string; prevShotId: string; nextShotId: string;
  onClose: () => void;
  onExtendPrevTrimOut: (shotId: string, nextTrimOutSec: number) => void;
  onWorkspaceUpdated: (ws: ProjectWorkspace, toastMsg: string) => void;
}) {
  const { workspace, episodeId, prevShotId, nextShotId, onClose, onExtendPrevTrimOut, onWorkspaceUpdated } = props;
  const client = getDesktopClient();

  const [analysis, setAnalysis] = useState<SeamAnalysisResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [strategy, setStrategy] = useState<Exclude<SeamRepairStrategy, "trim_only">>("insert_bridge");
  const [placement, setPlacement] = useState<SeamRepairPlacement>("insert_between");
  const [channelTab, setChannelTab] = useState<"flow" | "api">("flow");
  const [flowMode, setFlowMode] = useState<Exclude<SeamHandoffTarget, "api">>("flow_ingredients");
  const [flowUrl, setFlowUrl] = useState("https://flow.google.com/");
  const [actionBeat, setActionBeat] = useState("");
  const [promptText, setPromptText] = useState("");
  const [framePreviews, setFramePreviews] = useState<SeamAnalysisResult["framePreviews"]>();
  const [targetChoice, setTargetChoice] = useState("");
  const [frameReview, setFrameReview] = useState<SeamFrameReview>();
  const [firstLoaded, setFirstLoaded] = useState(false);
  const [targetLoaded, setTargetLoaded] = useState(false);
  const analysisRequest = useRef(0);

  const loadAnalysis = useCallback(async (initSelections = true) => {
    const request = ++analysisRequest.current;
    setLoading(true);
    setAnalysis(null);
    setErr(null);
    try {
      await flushPendingSaves();
      const res = await client.analyzeSeamContinuation({ projectId: workspace.project.id, episodeId, prevShotId, nextShotId });
      if (request !== analysisRequest.current) return;
      setAnalysis(res);
      if (initSelections) {
        const initStrat: Exclude<SeamRepairStrategy, "trim_only"> = res.recommendedStrategy === "trim_only" ? "extend_tail" : res.recommendedStrategy;
        setStrategy(initStrat);
        setPlacement(res.recommendedPlacement);
        setFlowMode(res.recommendedHandoffTarget === "api" ? "flow_ingredients" : res.recommendedHandoffTarget);
        setActionBeat(res.defaultActionBeat);
        setPromptText(res.compiledPrompt);
      }
    } catch (e) {
      if (request === analysisRequest.current) setErr(e instanceof Error ? e.message : "接缝素材分析失败");
    } finally {
      if (request === analysisRequest.current) setLoading(false);
    }
  }, [client, workspace.project.id, episodeId, prevShotId, nextShotId]);

  useEffect(() => {
    void loadAnalysis(true);
    return () => { analysisRequest.current++; };
  }, [loadAnalysis]);
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const prevShot = workspace.shots.find((s) => s.id === prevShotId);
  const nextShot = workspace.shots.find((s) => s.id === nextShotId);

  const syncStrategyPrompt = (nextStrategy: Exclude<SeamRepairStrategy, "trim_only">, nextBeat = actionBeat) => {
    if (!analysis || !prevShot || !nextShot) return;
    setPromptText(compileSeamContinuationPrompt({
      workspace, prevShot, nextShot, strategy: nextStrategy,
      actionBeat: nextBeat.trim() || analysis.defaultActionBeat,
      targetZoneLabel: analysis.targetZoneLabel, excludedZoneLabels: analysis.excludedZoneLabels, groundedRefs: analysis.groundedRefs,
    }));
  };

  const activeTarget: SeamHandoffTarget = channelTab === "api" ? "api" : flowMode;
  const activeCompat = useMemo(() => {
    if (!analysis || !prevShot || !nextShot) return null;
    const prevZone = resolveShotEffectiveZone(workspace, prevShot, "out");
    return resolveSeamHandoffCompatibility({
      strategy, handoffTarget: activeTarget, sameZone: analysis.sameZone,
      excludedPrevFromNext: Boolean(prevZone.zoneLabel && analysis.excludedZoneLabels.includes(prevZone.zoneLabel)),
      hasPrevVideo: isVideoMediaPath(resolveActiveVisualTake(prevShot, workspace.takes)?.mediaPath ?? ""),
      hasNextVideo: isVideoMediaPath(resolveActiveVisualTake(nextShot, workspace.takes)?.mediaPath ?? ""),
      hasGroundedRefs: analysis.groundedRefs.length > 0,
      missingSceneLabel: analysis.targetZoneLabel && !analysis.groundedRefs.some((r) => r.kind === "scene") ? analysis.targetZoneLabel : undefined,
      protocol: analysis.apiProtocol, modelId: analysis.apiModelId, durationSec: placement === "replace_prev" ? prevShot.durationSec : nextShot.durationSec,
    });
  }, [analysis, prevShot, nextShot, workspace, strategy, activeTarget, placement]);

  useEffect(() => { setFramePreviews(undefined); setFrameReview(undefined); setTargetChoice(""); }, [workspace.project.id, episodeId, prevShotId, nextShotId]);
  const targetAsset = targetChoice.startsWith("asset:") ? workspace.assets.find((asset) => asset.id === targetChoice.slice(6)) : undefined;
  const selectedTarget = targetChoice === "next" ? framePreviews?.next : targetAsset?.mediaPath && targetAsset.mediaSha256 ? { mediaPath: targetAsset.mediaPath, mediaSha256: targetAsset.mediaSha256 } : null;
  const reviewCurrent = Boolean(frameReview && frameReview.strategy === strategy && frameReview.placement === placement && frameReview.prompt === promptText.trim() && frameReview.targetChoice === targetChoice && frameReview.firstSha256 === framePreviews?.first?.mediaSha256 && frameReview.targetSha256 === (selectedTarget?.mediaSha256 ?? null));
  const inspectFrames = async () => {
    const request = analysisRequest.current;
    setBusy("frames"); setErr(null); setFrameReview(undefined); setFramePreviews(undefined); setFirstLoaded(false); setTargetLoaded(false);
    try {
      if (!(await flushPendingSaves())) throw new Error("保存失败，请先重试。");
      const result = await client.analyzeSeamContinuation({ projectId: workspace.project.id, episodeId, prevShotId, nextShotId, previewFrames: true });
      if (request !== analysisRequest.current) return;
      setFramePreviews(result.framePreviews); setTargetChoice("");
    } catch (error) { if (request === analysisRequest.current) setErr(error instanceof Error ? error.message : "提取参考帧失败"); }
    finally { setBusy(null); }
  };
  const liveContradictions = useMemo(() => {
    if (!analysis || !prevShot || !nextShot) return [];
    return detectPromptContradictions({ prompt: promptText, excludedZoneLabels: analysis.excludedZoneLabels, prevShot, nextShot });
  }, [analysis, prevShot, nextShot, promptText]);

  const handleSelectStrategy = (id: Exclude<SeamRepairStrategy, "trim_only">) => {
    setStrategy(id);
    if (id === "extend_tail") { setPlacement("replace_next"); setFlowMode("flow_frames"); }
    else if (id === "new_angle") { setPlacement("replace_next"); setFlowMode("flow_ingredients"); }
    else { setPlacement("insert_between"); setFlowMode("flow_ingredients"); }
    syncStrategyPrompt(id);
  };

  const handleExtendTrim = async () => {
    if (!analysis) return;
    const targetOut = Number(Math.min(analysis.prevSourceDurationSec, analysis.prevTrimOutSec + 0.5).toFixed(2));
    onExtendPrevTrimOut(prevShotId, targetOut);
    await flushPendingSaves();
    setNotice(`已零成本延长前镜出点至 ${targetOut}s，请重新「看接缝 ±1s」确认`);
    await loadAnalysis(false);
  };

  const handleExportFlow = async () => {
    setBusy("flow"); setErr(null); setNotice(null);
    try {
      if (!(await flushPendingSaves())) throw new Error("保存失败，请先重试。");
      const res = await client.exportSeamFlowPack({
        projectId: workspace.project.id, episodeId, prevShotId, nextShotId,
        strategy, placement, handoffTarget: flowMode, actionBeat, promptOverride: promptText,
        ...(activeCompat?.includePrevTailFrame && reviewCurrent ? { frameReview } : {}),
        flowUrl, openFlowInBrowser: true,
      });
      if (!res.ok) { setErr(res.message); return; }
      setNotice(res.message);
      if (res.workspace) onWorkspaceUpdated(res.workspace, res.message);
      await loadAnalysis(false);
    } catch (e) { setErr(e instanceof Error ? e.message : "打包 Flow 接缝素材失败"); }
    finally { setBusy(null); }
  };

  const handleSubmitApi = async () => {
    setBusy("api"); setErr(null); setNotice(null);
    try {
      if (!(await flushPendingSaves())) throw new Error("保存失败，请先重试。");
      const res = await client.submitSeamApiContinuation({
        projectId: workspace.project.id, episodeId, prevShotId, nextShotId,
        strategy, placement, actionBeat, promptOverride: promptText,
        ...(activeCompat?.includePrevTailFrame && reviewCurrent ? { frameReview } : {}),
      });
      if (!res.ok) { setErr(res.message); return; }
      setNotice(res.message);
      if (res.workspace) onWorkspaceUpdated(res.workspace, res.message);
      await loadAnalysis(false);
    } catch (e) { setErr(e instanceof Error ? e.message : "提交 API 生成失败"); }
    finally { setBusy(null); }
  };

  const handleImportCandidate = async (scanDir?: string, packed?: SeamContinuationCandidate) => {
    setBusy("import"); setErr(null); setNotice(null);
    try {
      const res = await client.importSeamCandidate({
        projectId: workspace.project.id, episodeId, prevShotId, nextShotId,
        strategy: packed?.strategy ?? strategy, placement: packed?.placement ?? placement,
        handoffTarget: packed?.handoffTarget ?? activeTarget, actionBeat, prompt: promptText, candidateId: packed?.id,
        scanDropDir: scanDir,
      });
      if (!res.ok) { setErr(res.message); return; }
      setNotice(res.message);
      if (res.workspace) onWorkspaceUpdated(res.workspace, res.message);
      await loadAnalysis(false);
    } catch (e) { setErr(e instanceof Error ? e.message : "回流导入失败"); }
    finally { setBusy(null); }
  };

  // The persisted workspace may contain paths from a closed session or another
  // machine. Only the main process can authorize scanning this specific pack.
  const authorized = analysis?.projectId === workspace.project.id && analysis.episodeId === episodeId &&
    analysis.prevShotId === prevShotId && analysis.nextShotId === nextShotId ? analysis.candidates : [];
  const liveCandidates = (nextShot?.seamState?.seamContinuations ?? nextShot?.performanceSheet?.seamContinuations ?? authorized)
    .map(c => {
      const binding = authorized.find(a => a.id === c.id && a.dropDir === c.dropDir && a.packDir === c.packDir);
      return binding ? c : { ...c, dropDir: null, packDir: null };
    });
  const packed = liveCandidates.find(c => c.status === "packed_awaiting_manual_flow" && c.dropDir);
  const lastDropDir = packed?.dropDir;
  const lastPackDir = packed?.packDir;

  return (
    <div role="dialog" aria-modal="true" data-testid="seam-continuation-modal" className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4">
      <div className="w-full max-w-3xl max-h-[90vh] rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-surface)] shadow-2xl flex flex-col overflow-hidden">
        <div className="px-4 py-3 border-b border-[var(--border-subtle)] flex items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <Film className="w-4 h-4 text-[var(--accent-primary-text)] shrink-0" />
            <span className="text-[13px] font-semibold text-[var(--text-primary)] truncate">
              生成接缝接续片段{analysis ? `（镜 ${String(analysis.prevShotIndex).padStart(2, "0")} → ${String(analysis.nextShotIndex).padStart(2, "0")}）` : ""}
            </span>
          </div>
          <button type="button" onClick={onClose} aria-label="关闭弹窗" className="p-1 rounded-md text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"><X className="w-4 h-4" /></button>
        </div>

        <div className="p-4 overflow-y-auto flex flex-col gap-3 text-[12px]">
          {loading && <div className="py-8 flex items-center justify-center gap-2 text-[var(--text-muted)]"><Loader2 className="w-4 h-4 animate-spin" /><span>正在读取实际采用剪出点与项目参考…</span></div>}
          {err && <div className="rounded-lg border border-[var(--accent-danger-border)] bg-[var(--accent-danger-soft)] px-3 py-2 text-[11px] text-[var(--accent-danger-text)]">{err}</div>}
          {notice && <div className="rounded-lg border border-[var(--accent-success-border)] bg-[var(--accent-success-soft)] px-3 py-2 text-[11px] text-[var(--accent-success-ink)] flex items-center gap-1.5"><CheckCircle2 className="w-3.5 h-3.5 text-[var(--accent-success-text)] shrink-0" /><span>{notice}</span></div>}

          {!loading && analysis && (
            <>
              {analysis.canFixWithoutGeneration && (
                <div data-testid="seam-zero-cost-banner" className="rounded-xl border border-[var(--accent-amber-border)] bg-[var(--accent-amber-soft)] p-3 flex flex-col gap-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-semibold text-[11px] text-[var(--accent-amber-ink)] flex items-center gap-1.5"><Scissors className="w-3.5 h-3.5 text-[var(--accent-amber-text)]" /><span>免生成修复建议（先省额度）</span></span>
                    {analysis.sparePrevTailSec >= 0.5 && (
                      <button type="button" data-testid="btn-extend-prev-trim" onClick={() => void handleExtendTrim()} className="btn-secondary h-6 px-2.5 text-[10px]">
                        延展前镜出点 +0.5s（零生成）
                      </button>
                    )}
                  </div>
                  <ul className="text-[11px] text-[var(--accent-amber-ink)] list-disc pl-4 space-y-0.5">
                    {analysis.noGenReasons.map((r, i) => <li key={i}>{r}</li>)}
                  </ul>
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                {STRATEGIES.map((s) => {
                  const active = strategy === s.id;
                  const rec = analysis.recommendedStrategy === s.id;
                  return (
                    <button key={s.id} type="button" data-testid={`seam-strategy-${s.id}`} onClick={() => handleSelectStrategy(s.id)}
                      className={`text-left rounded-xl p-2.5 border transition-colors cursor-pointer ${active ? "border-[var(--accent-primary)] bg-[var(--accent-primary-soft)]" : "border-[var(--border-subtle)] bg-[var(--bg-inset)] hover:border-[var(--border-strong)]"}`}>
                      <div className="flex items-center justify-between gap-1 font-medium text-[var(--text-primary)] text-[11px]">
                        <span>{s.label}</span>
                        {rec && <span className="px-1.5 py-0.5 rounded bg-[var(--accent-primary)] text-white text-[9px]">系统推荐</span>}
                      </div>
                      <div className="text-[10px] text-[var(--text-muted)] mt-1 leading-snug">{s.desc}</div>
                    </button>
                  );
                })}
              </div>

              {analysis.strategyReasons.length > 0 && (
                <div className="text-[11px] text-[var(--text-secondary)] px-1">{analysis.strategyReasons.join("；")}</div>
              )}

              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[11px] text-[var(--text-muted)] mr-1">回片落位：</span>
                {PLACEMENTS.map((p) => (
                  <button key={p.id} type="button" data-testid={`seam-placement-${p.id}`} onClick={() => setPlacement(p.id)}
                    className={`px-2.5 py-1 rounded-full border text-[10px] cursor-pointer ${placement === p.id ? "border-[var(--accent-primary)] bg-[var(--accent-primary-soft)] text-[var(--text-primary)] font-medium" : "border-[var(--border-subtle)] bg-[var(--bg-inset)] text-[var(--text-secondary)]"}`}>
                    {p.label}
                  </button>
                ))}
              </div>
              <div className="text-[10px] text-[var(--text-muted)] px-1">{analysis.timelineImpactByPlacement[placement].summary}</div>

              <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-3 flex flex-col gap-2">
                <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                  <span className="font-medium text-[var(--text-primary)]">本次提取真实素材与唯一提示词</span>
                  <span className="text-[10px] text-[var(--text-muted)]">
                    采用出点 {analysis.prevTrimInSec.toFixed(2)}–{analysis.prevTrimOutSec.toFixed(2)}s
                    {analysis.excludedZoneLabels.length > 0 ? ` · 已排除旧区：${analysis.excludedZoneLabels.join("、")}` : ""}
                  </span>
                </div>
                {activeCompat && (
                  <div className="text-[10px] text-[var(--text-secondary)]">
                    发送附件：{[
                      activeCompat.includeTailClip ? "前镜采用尾段 MP4(≤2s)" : "",
                      activeCompat.includePrevTailFrame ? "前镜采用出点首帧 PNG" : "",
                      activeCompat.includeNextHeadFrame ? "后镜采用入点尾帧 PNG" : "",
                      activeCompat.includeLockedRefs ? `锁定参考(${analysis.groundedRefs.map((r) => r.name).join("、") || "无"})` : "",
                    ].filter(Boolean).join(" + ") || "暂无可用附件"}
                  </div>
                )}
                <input type="text" value={actionBeat} onChange={(e) => { setActionBeat(e.target.value); syncStrategyPrompt(strategy, e.target.value); }}
                  placeholder="描述核心交接或续演动作..." className="w-full h-7 px-2.5 rounded-lg bg-[var(--bg-surface)] border border-[var(--border-subtle)] text-[11px] text-[var(--text-primary)]" />
                <textarea value={promptText} onChange={(e) => setPromptText(e.target.value)} rows={4} data-testid="seam-prompt-textarea"
                  className="w-full p-2.5 rounded-lg bg-[var(--bg-surface)] border border-[var(--border-subtle)] text-[11px] text-[var(--text-primary)] leading-relaxed" />
                {liveContradictions.length > 0 && (
                  <div data-testid="seam-prompt-contradiction-banner" className="rounded-lg border border-[var(--accent-danger-border)] bg-[var(--accent-danger-soft)] px-2.5 py-1.5 text-[10px] text-[var(--accent-danger-text)] flex items-start gap-1.5">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                    <span>{liveContradictions.join("；")}</span>
                  </div>
                )}
              </div>

              <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-3 flex flex-col gap-2.5">
                <div className="flex items-center gap-2">
                  <button type="button" onClick={() => setChannelTab("flow")} className={`px-3 py-1 rounded-lg text-[11px] font-medium cursor-pointer border ${channelTab === "flow" ? "border-[var(--accent-primary)] bg-[var(--accent-primary-soft)] text-[var(--text-primary)]" : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)]"}`}>
                    Google Flow 网页（会员外采）
                  </button>
                  <button type="button" onClick={() => setChannelTab("api")} className={`px-3 py-1 rounded-lg text-[11px] font-medium cursor-pointer border ${channelTab === "api" ? "border-[var(--accent-primary)] bg-[var(--accent-primary-soft)] text-[var(--text-primary)]" : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)]"}`}>
                    已接通视频 API（{analysis.apiProviderConfigured ? analysis.apiModelId : "未配置"}）
                  </button>
                </div>

                {activeCompat?.includePrevTailFrame && <div className="rounded border p-2 text-xs space-y-2" data-testid="seam-frame-review">
                  <p>先检查实际起帧与目标：旧后镜入点可能含要删除的内容。可不使用目标，或选用其他图片资产；不改变原镜头选版。</p>
                  <button type="button" disabled={Boolean(busy)} onClick={() => void inspectFrames()}>提取并查看接缝帧</button>
                  {framePreviews && <>
                    {framePreviews.first && <div>起帧（前镜出点）<img alt="待确认起帧" className="max-h-36" src={client.mediaUrl(workspace.project.id, framePreviews.first.mediaPath)} onLoad={() => setFirstLoaded(true)} onError={() => setFirstLoaded(false)} /></div>}
                    {framePreviews.next && <div>原后镜入点（可排除）<img alt="原后镜入点" className="max-h-36" src={client.mediaUrl(workspace.project.id, framePreviews.next.mediaPath)} /></div>}
                    <label>目标帧选择 <select value={targetChoice} onChange={(event) => { setTargetChoice(event.target.value); setTargetLoaded(false); setFrameReview(undefined); }}>
                      <option value="">请选择</option><option value="none">不使用目标帧，仅使用起帧</option>
                      {framePreviews.next && <option value="next">使用原后镜入点</option>}
                      {workspace.assets.filter((asset) => asset.mediaPath && asset.mediaSha256).map((asset) => <option key={asset.id} value={`asset:${asset.id}`}>使用素材：{asset.name}</option>)}
                    </select></label>
                    {selectedTarget && <img key={selectedTarget.mediaSha256} alt="所选目标帧" className="max-h-36" src={client.mediaUrl(workspace.project.id, selectedTarget.mediaPath)} onLoad={() => setTargetLoaded(true)} onError={() => setTargetLoaded(false)} />}
                    <button type="button" disabled={!framePreviews.first || !firstLoaded || !targetChoice || !promptText.trim() || (targetChoice !== "none" && (!selectedTarget || !targetLoaded))} onClick={() => {
                      if (framePreviews.first) setFrameReview({ firstSha256: framePreviews.first.mediaSha256, targetSha256: selectedTarget?.mediaSha256 ?? null, targetChoice, prompt: promptText.trim(), strategy, placement });
                    }}>{reviewCurrent ? "本次画面已确认" : "我已核对起帧及目标选择"}</button>
                  </>}
                </div>}

                {channelTab === "flow" ? (
                  <div className="flex flex-col gap-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      {FLOW_MODES.map((m) => (
                        <button key={m.id} type="button" onClick={() => setFlowMode(m.id)}
                          className={`px-2 py-1 rounded-md border text-[10px] cursor-pointer ${flowMode === m.id ? "border-[var(--accent-primary)] bg-[var(--bg-surface)] text-[var(--accent-primary-text)] font-medium" : "border-[var(--border-subtle)] text-[var(--text-muted)]"}`}>
                          {m.label}
                        </button>
                      ))}
                      <input type="url" value={flowUrl} onChange={(e) => setFlowUrl(e.target.value)} placeholder="https://flow.google.com/"
                        className="flex-1 min-w-[180px] h-6 px-2 rounded bg-[var(--bg-surface)] border border-[var(--border-subtle)] text-[10px] text-[var(--text-primary)]" />
                    </div>
                    {activeCompat?.warnings.map((w, i) => <div key={i} className="text-[10px] text-[var(--accent-amber-text)]">{w}</div>)}
                    {activeCompat?.blockingReason && <div className="text-[10px] text-[var(--accent-danger-text)]">{activeCompat.blockingReason}</div>}
                    <div className="flex flex-wrap items-center gap-2">
                      <button type="button" data-testid="btn-export-flow-seam-pack" disabled={Boolean(busy) || Boolean(activeCompat?.blockingReason) || Boolean(activeCompat?.includePrevTailFrame && !reviewCurrent)} onClick={() => void handleExportFlow()} className="btn-primary h-7 px-3 text-[11px]">
                        {busy === "flow" ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <ExternalLink className="w-3.5 h-3.5" />}
                        <span>打包接缝素材并打开 Flow</span>
                      </button>
                      {lastDropDir && (
                        <button type="button" data-testid="btn-scan-seam-drop" disabled={Boolean(busy)} onClick={() => void handleImportCandidate(lastDropDir, packed)} className="btn-secondary h-7 px-2.5 text-[11px]">
                          <FolderSearch className="w-3.5 h-3.5" />
                          <span>扫描回流目录</span>
                        </button>
                      )}
                      {lastPackDir && (
                        <button type="button" onClick={() => void client.revealPathInFolder(lastPackDir)} className="btn-secondary h-7 px-2.5 text-[11px]">
                          <FolderOpen className="w-3.5 h-3.5" />
                          <span>打开包目录</span>
                        </button>
                      )}
                      <button type="button" data-testid="btn-import-seam-mp4" disabled={Boolean(busy)} onClick={() => void handleImportCandidate()} className="btn-secondary h-7 px-2.5 text-[11px]">
                        <Upload className="w-3.5 h-3.5" />
                        <span>手动导入回片 MP4</span>
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="flex flex-col gap-2">
                    <div className="text-[11px] text-[var(--text-secondary)]">
                      当前路由：{analysis.apiProviderLabel}{analysis.apiModelId ? ` · ${analysis.apiModelId}` : ""}
                      {activeCompat ? `（提交模式：${activeCompat.effectiveVideoGenMode}）` : ""}
                    </div>
                    {activeCompat?.warnings.map((w, i) => <div key={i} className="text-[10px] text-[var(--accent-amber-text)]">{w}</div>)}
                    {activeCompat?.blockingReason && <div className="text-[10px] text-[var(--accent-danger-text)]">{activeCompat.blockingReason}</div>}
                    <div className="flex items-center gap-2">
                      <button type="button" data-testid="btn-submit-seam-api" disabled={Boolean(busy) || Boolean(activeCompat?.blockingReason) || Boolean(activeCompat?.includePrevTailFrame && !reviewCurrent)} onClick={() => void handleSubmitApi()} className="btn-primary h-7 px-3 text-[11px]">
                        {busy === "api" ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Sparkles className="w-3.5 h-3.5" />}
                        <span>确认并提交 API 生成</span>
                      </button>
                      <button type="button" data-testid="btn-import-seam-mp4" disabled={Boolean(busy)} onClick={() => void handleImportCandidate()} className="btn-secondary h-7 px-2.5 text-[11px]">
                        <Upload className="w-3.5 h-3.5" />
                        <span>手动导入本地 MP4</span>
                      </button>
                    </div>
                  </div>
                )}
              </div>

              <SeamCandidateComparePanel
                projectId={workspace.project.id} episodeId={episodeId} prevShotId={prevShotId} nextShotId={nextShotId}
                candidates={liveCandidates} timelineImpactByPlacement={analysis.timelineImpactByPlacement}
                onWorkspaceUpdated={onWorkspaceUpdated}
                onScanPackDropDir={(c) => void handleImportCandidate(c.dropDir ?? undefined, c)}
              />
            </>
          )}
        </div>
      </div>
    </div>
  );
}
