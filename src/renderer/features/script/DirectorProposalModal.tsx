import type {
  DirectorCharacterResolution,
  DirectorNormalizationItem,
  DirectorProposalInspectionResult,
  DirectorProposedShotExtra,
} from "@shared/director-v33-types";
import { ANTIGRAVITY_DIRECTOR_SOURCE, WEB_DIRECTOR_SOURCE } from "@shared/director-web-handoff";
import { reviewPropContinuity } from "@shared/prop-continuity";
import {
  matchProposedScenesToExisting,
  matchProposedShotsToExisting,
  type FlatProposedShot,
} from "@shared/shot-matcher";
import {
  AlertTriangle,
  BookOpen,
  CheckCircle2,
  ClipboardCheck,
  Film,
  ShieldAlert,
  Sparkles,
  Star,
  X,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { ModalShell } from "../../components/ui/OverlayShell";
import { SlidingSegmentedControl } from "../../components/ui/SlidingSegmentedControl";
import { getDesktopClient } from "../../lib/desktop-client";
import { useAiGenerationStore } from "../../store/useAiGenerationStore";
import { useStudioStore } from "../../store/useStudioStore";
import {
  DirectorCharacterDisambiguationPanel,
  DirectorDialogueAdaptationPanel,
  DirectorFieldConflictsPanel,
  DirectorNormalizationsPanel,
} from "./DirectorProposalDecisionPanels";
import {
  DirectorProposalOutlinePanel,
  DirectorProposalReviewPanel,
  TraceBanner,
} from "./DirectorProposalOutlineReview";

type ProposalTab = "outline" | "shots" | "review";

function extractLocalNormalizations(
  proposal: NonNullable<ReturnType<typeof useAiGenerationStore.getState>["directorProposal"]>,
): DirectorNormalizationItem[] {
  const items: DirectorNormalizationItem[] = [];
  let flatShotIndex = 0;
  for (const scene of proposal.scenes) {
    for (const shot of scene.shots) {
      for (const raw of shot.normalizationWarnings ?? []) {
        const match = raw.match(/^([^：:]+)[：:]\s*(.+?)\s*→\s*(.+?)(?:（([^）]+)）)?$/);
        items.push({
          flatShotIndex,
          sceneTitle: scene.title,
          shotTitle: shot.title,
          fieldLabel: match?.[1]?.trim() ?? "镜头参数",
          originalValue: match?.[2]?.trim() ?? "原始建议",
          replacementValue: match?.[3]?.trim() ?? "系统默认值",
          reason: match?.[4]?.trim() ?? raw,
          raw,
        });
      }
      flatShotIndex += 1;
    }
  }
  return items;
}

export function DirectorProposalModal() {
  const proposal = useAiGenerationStore((s) => s.directorProposal);
  const proposalTarget = useAiGenerationStore((s) => s.directorProposalTarget);
  const directorApplyError = useAiGenerationStore((s) => s.directorApplyError);
  const directorLoading = useAiGenerationStore((s) => s.directorLoading);
  const close = useAiGenerationStore((s) => s.closeDirectorProposal);
  const apply = useAiGenerationStore((s) => s.applyDirector);
  const proposeDirector = useAiGenerationStore((s) => s.proposeDirector);
  const workspace = useStudioStore((s) => s.workspace);
  const activeEpisodeId = useStudioStore((s) => s.activeEpisodeId);
  const setStage = useStudioStore((s) => s.setStage);

  const [tab, setTab] = useState<ProposalTab>("shots");
  const [allowIncompleteEnding, setAllowIncompleteEnding] = useState(false);
  const [allowDialogueAdaptation, setAllowDialogueAdaptation] = useState(false);
  const [acceptNormalizations, setAcceptNormalizations] = useState(false);
  const [shotFieldChoices, setShotFieldChoices] = useState<Record<string, "keep" | "proposal">>({});
  const [characterResolutions, setCharacterResolutions] = useState<
    Record<string, DirectorCharacterResolution>
  >({});
  const [inspection, setInspection] = useState<DirectorProposalInspectionResult | null>(null);
  const [inspectLoading, setInspectLoading] = useState(false);
  const inspectSeqRef = useRef(0);

  const lastProposalRef = useRef(proposal);
  if (proposal) lastProposalRef.current = proposal;
  const activeProposal = proposal ?? lastProposalRef.current;
  const propReview = activeProposal ? reviewPropContinuity(activeProposal) : null;

  useEffect(() => {
    if (proposal) {
      setTab("shots");
      setAllowIncompleteEnding(false);
      setAllowDialogueAdaptation(false);
      setAcceptNormalizations(false);
      setShotFieldChoices({});
      setCharacterResolutions({});
      setInspection(null);
    }
  }, [proposal]);

  const targetProjectId = proposalTarget?.projectId ?? activeProposal?.targetProjectId ?? null;
  const targetEpId =
    proposalTarget?.episodeId ??
    activeProposal?.targetEpisodeId ??
    activeEpisodeId ??
    workspace?.episodes[0]?.id ??
    null;
  const targetEpTitle =
    proposalTarget?.episodeTitle ??
    activeProposal?.targetEpisodeTitle ??
    workspace?.episodes.find((e) => e.id === targetEpId)?.title ??
    "";
  const isProjectMatch = !targetProjectId || !workspace || workspace.project.id === targetProjectId;
  const currentEpId = activeEpisodeId ?? workspace?.episodes[0]?.id ?? null;
  const isEpisodeMatch = !targetEpId || !currentEpId || targetEpId === currentEpId;
  const isDifferentActiveEpisode = Boolean(targetEpId && currentEpId && targetEpId !== currentEpId);

  const runInspect = useCallback(
    async (resolutionsOverride?: Record<string, DirectorCharacterResolution>) => {
      if (!proposal || !workspace || !targetProjectId || !targetEpId || !isProjectMatch) return;
      const client = getDesktopClient();
      if (typeof client.directorInspectProposal !== "function") return;
      const seq = ++inspectSeqRef.current;
      setInspectLoading(true);
      try {
        const res = await client.directorInspectProposal({
          projectId: targetProjectId,
          episodeId: targetEpId,
          proposal,
          characterResolutions: resolutionsOverride ?? characterResolutions,
        });
        if (seq === inspectSeqRef.current) {
          setInspection(res);
        }
      } catch {
        // leave previous inspection intact
      } finally {
        if (seq === inspectSeqRef.current) {
          setInspectLoading(false);
        }
      }
    },
    [proposal, workspace, targetProjectId, targetEpId, isProjectMatch, characterResolutions],
  );

  useEffect(() => {
    if (!proposal || !isProjectMatch || !isEpisodeMatch) return;
    void runInspect(characterResolutions);
  }, [proposal, isProjectMatch, isEpisodeMatch, workspace?.project.updatedAt, characterResolutions, runInspect]);

  const prevScenes =
    workspace && targetEpId && isProjectMatch
      ? workspace.scenes
          .filter((s) => s.episodeId === targetEpId)
          .sort((a, b) => a.orderIndex - b.orderIndex)
      : [];
  const prevShots =
    workspace && targetEpId && isProjectMatch
      ? workspace.shots
          .filter((s) => s.episodeId === targetEpId)
          .sort((a, b) => a.orderIndex - b.orderIndex)
      : [];

  const flatProposed: FlatProposedShot[] = [];
  if (activeProposal) {
    activeProposal.scenes.forEach((sc, scIdx) => {
      for (const sh of sc.shots) {
        flatProposed.push({ flatIndex: flatProposed.length, sceneIndex: scIdx, shot: sh });
      }
    });
  }
  const matchedScenes = activeProposal
    ? matchProposedScenesToExisting(activeProposal.scenes, prevScenes)
    : new Map();
  const matchedMap = matchProposedShotsToExisting(flatProposed, prevShots, {
    matchedSceneByIndex: matchedScenes,
  });
  const matchedIds = new Set([...matchedMap.values()].map((s) => s.id));
  const removedCount = prevShots.filter((s) => !matchedIds.has(s.id)).length;
  const newCount = flatProposed.length - matchedMap.size;
  const totalShots = flatProposed.length;
  const paidVideoShots =
    activeProposal?.grounding?.paidVideoShotCount ??
    flatProposed.filter((f) => (f.shot.videoPlanMode ?? "paid_video") === "paid_video").length;
  const keyBeatCount =
    activeProposal?.grounding?.keyBeatCount ?? flatProposed.filter((f) => f.shot.keyBeat).length;
  const unconfirmedSpeakers = flatProposed.filter(
    (f) => f.shot.speakerStatus === "unconfirmed",
  ).length;
  const totalSec = activeProposal
    ? activeProposal.scenes.reduce((acc, sc) => acc + sc.shots.reduce((s, sh) => s + sh.durationSec, 0), 0)
    : 0;
  const reviewIssues = activeProposal?.reviewReport?.issues ?? [];
  const hasEndingUncoveredError =
    activeProposal?.grounding?.endingCovered === false ||
    reviewIssues.some((i) => i.category === "ending_uncovered");

  const normalizationItems =
    inspection?.normalizations ?? (activeProposal ? extractLocalNormalizations(activeProposal) : []);
  const hasNormalizations = normalizationItems.length > 0;
  const fieldConflicts = inspection?.merge.conflicts ?? [];
  const hasUnresolvedFieldConflicts = fieldConflicts.some((item) => !shotFieldChoices[item.key]);
  const hasBlockingMergeError = Boolean(inspection?.merge.mergeError);
  const characterIssues = inspection?.characterIssues ?? [];
  const hasUnresolvedCharacterIssues =
    characterIssues.length > 0 && !(inspection?.characterValidationPassed ?? false);
  const hasWrongSpeaker = Boolean(inspection?.dialogueStatus.hasWrongSpeaker);
  const needsDialogueAdaptationApproval =
    Boolean(inspection?.dialogueStatus.hasAdaptationsNeedingApproval) ||
    Boolean(directorApplyError?.includes("对白与原文存在冲突")) ||
    Boolean(directorApplyError?.includes("原对白改编批准已失效")) ||
    reviewIssues.some(
      (i) => i.severity === "error" && i.category === "ungrounded_dialogue",
    );

  const acceptDisabled =
    directorLoading ||
    inspectLoading ||
    Boolean(inspection?.scriptChanged) ||
    hasBlockingMergeError ||
    hasUnresolvedFieldConflicts ||
    (hasNormalizations && !acceptNormalizations) ||
    hasUnresolvedCharacterIssues ||
    hasWrongSpeaker ||
    (needsDialogueAdaptationApproval && !allowDialogueAdaptation) ||
    (hasEndingUncoveredError && !allowIncompleteEnding);

  async function handleAccept() {
    const applied = await apply({
      allowIncompleteEnding,
      allowDialogueAdaptation,
      allowNormalizations: acceptNormalizations,
      shotFieldChoices,
      characterResolutions,
    });
    if (applied) {
      await setStage("storyboard");
    }
  }

  let runningFlatIdx = 0;

  return (
    <ModalShell
      open={Boolean(proposal && isProjectMatch && isEpisodeMatch)}
      onClose={close}
      ariaLabel="三步拆镜提案预览"
      testId="director-proposal-modal"
      maxWidthClass="max-w-[860px]"
      className="max-h-[88vh] flex flex-col"
    >
      {activeProposal && (
        <>
          <div className="h-12 px-5 border-b border-[var(--border-subtle)] flex items-center justify-between gap-2 shrink-0">
            <div className="flex items-center gap-2 min-w-0">
              <Sparkles className="w-4 h-4 text-[var(--accent-primary-text)] shrink-0" />
              <h2 className="text-[15px] font-semibold text-[var(--text-primary)] truncate tabular-nums">
                拆镜提案{targetEpTitle ? ` · ${targetEpTitle}` : ""}（{activeProposal.scenes.length} 场 · {totalShots} 剪辑镜 / {paidVideoShots} 付费视频镜 · {totalSec}s）
              </h2>
              <span
                className={`px-2 py-0.5 rounded text-[11px] shrink-0 ${
                  activeProposal.sourceMode === "ai" && activeProposal.providerSummary !== WEB_DIRECTOR_SOURCE
                    ? "bg-[var(--accent-success-soft)] text-[var(--accent-success-text)]"
                    : "bg-[var(--accent-amber-soft)] text-[var(--accent-amber-text)]"
                }`}
              >
                {activeProposal.providerSummary === WEB_DIRECTOR_SOURCE
                  ? "Gemini 网页回填"
                  : activeProposal.providerSummary === ANTIGRAVITY_DIRECTOR_SOURCE
                    ? "Antigravity Agent"
                    : activeProposal.sourceMode === "ai"
                      ? "AI 拆镜"
                      : "本地规则建议"}
              </span>
            </div>
            <button
              type="button"
              aria-label="关闭"
              onClick={close}
              className="aivora-pressable p-1 rounded-lg hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="px-5 py-2.5 bg-[var(--bg-inset)] border-b border-[var(--border-subtle)] flex flex-col gap-2">
            {activeProposal.sourceMode === "offline_preview" && (
              <div
                data-testid="offline-proposal-disclaimer"
                className="rounded-lg px-3 py-2 bg-[var(--accent-amber-soft)] border border-[var(--accent-amber-border)] text-[11px] text-[var(--accent-amber-ink)] flex flex-wrap items-center justify-between gap-2"
              >
                <span>
                  <strong>本地规则建议，非模型/观众评估</strong>
                  ：保持台词、说话人与原文出处不变，作者可在保守逐句与变化合镜方案间对比并决定是否采纳。
                </span>
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    data-testid="modal-switch-offline-conservative"
                    disabled={directorLoading}
                    onClick={() => void proposeDirector({ mode: "offline", offlineOption: "conservative" })}
                    className="btn-secondary h-6 px-2 text-[11px]"
                  >
                    保守逐句
                  </button>
                  <button
                    type="button"
                    data-testid="modal-switch-offline-compact"
                    disabled={directorLoading}
                    onClick={() => void proposeDirector({ mode: "offline", offlineOption: "compact" })}
                    className="btn-secondary h-6 px-2 text-[11px]"
                  >
                    变化合镜候选
                  </button>
                </div>
              </div>
            )}

            {propReview && (
              <div
                data-testid="director-continuity-coverage"
                className="rounded-lg px-2.5 py-1.5 bg-[var(--accent-amber-soft)]/70 border border-[var(--accent-amber-border)] text-[11px] text-[var(--accent-amber-ink)]"
              >
                {propReview.status === "conflict"
                  ? "道具持有人或手别存在待解决冲突，采纳时将拦截。"
                  : propReview.status === "unknown"
                    ? "道具持有人或手别信息不足，连戏待人工核对。"
                    : "已检查场内录入的道具持有人与手别。"}
                {" "}跨场、同名身份和实际画面仍需人工核对；角色知情、误信和谎言尚未自动核验。
              </div>
            )}

            {directorApplyError && (
              <div
                role="alert"
                data-testid="director-apply-error"
                className="rounded-lg px-3 py-2 bg-[var(--accent-danger-soft)] border border-[var(--accent-danger-border)] text-[11px] text-[var(--accent-danger-ink)] flex items-center justify-between gap-2"
              >
                <div className="flex items-start gap-1.5 min-w-0">
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5 text-[var(--accent-danger-text)]" />
                  <span>{directorApplyError}</span>
                </div>
                <button
                  type="button"
                  disabled={directorLoading}
                  onClick={() =>
                    void proposeDirector({
                      mode: activeProposal?.sourceMode === "offline_preview" ? "offline" : "ai",
                    })
                  }
                  className="btn-secondary h-7 px-2.5 text-[11px] shrink-0"
                >
                  重新生成
                </button>
              </div>
            )}

            {inspection?.scriptChanged && (
              <div
                role="alert"
                data-testid="director-script-changed-alert"
                className="rounded-lg px-3 py-2 bg-[var(--accent-danger-soft)] border border-[var(--accent-danger-border)] text-[11px] text-[var(--accent-danger-ink)]"
              >
                剧本正文在生成提案后已变化，旧提案已失效，请重新生成提案。
              </div>
            )}

            {isDifferentActiveEpisode && (
              <div
                data-testid="director-proposal-episode-notice"
                className="rounded-lg px-2.5 py-1.5 bg-[var(--accent-amber-soft)] border border-[var(--accent-amber-border)] text-[11px] text-[var(--accent-amber-ink)] flex items-center gap-1.5"
              >
                <AlertTriangle className="w-3.5 h-3.5 shrink-0 text-[var(--accent-amber-text)]" />
                <span>
                  此提案归属「{targetEpTitle || "原分集"}」，点击采纳将严格写入该分集并自动切回，不会覆盖你刚切到的分集。
                </span>
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2">
              <SlidingSegmentedControl<ProposalTab>
                ariaLabel="三步提案视图切换"
                value={tab}
                onChange={setTab}
                options={[
                  {
                    id: "outline",
                    testId: "proposal-tab-outline",
                    content: () => (
                      <>
                        <BookOpen className="w-3.5 h-3.5" />
                        <span>① 编剧分场</span>
                      </>
                    ),
                  },
                  {
                    id: "shots",
                    testId: "proposal-tab-shots",
                    content: () => (
                      <>
                        <Film className="w-3.5 h-3.5" />
                        <span>② 导演分镜 ({totalShots})</span>
                      </>
                    ),
                  },
                  {
                    id: "review",
                    testId: "proposal-tab-review",
                    content: () => (
                      <>
                        <ClipboardCheck className="w-3.5 h-3.5" />
                        <span>
                          ③ 原文审片{reviewIssues.length > 0 ? ` (${reviewIssues.length})` : ""}
                        </span>
                      </>
                    ),
                  },
                ]}
              />

              <div className="flex flex-wrap items-center gap-2 text-[11px] text-[var(--text-secondary)] tabular-nums">
                <span>
                  保留 {matchedMap.size} · 新增 {newCount}
                  {removedCount > 0 ? ` · 移除 ${removedCount}` : ""}
                </span>
                {keyBeatCount > 0 && (
                  <span className="text-[var(--accent-success-text)] font-medium">
                    · 关键节拍 {keyBeatCount}
                  </span>
                )}
                {unconfirmedSpeakers > 0 && (
                  <span className="text-[var(--accent-amber-text)] font-medium">
                    · 待确认说话人 {unconfirmedSpeakers}
                  </span>
                )}
              </div>
            </div>

            {activeProposal.grounding && (
              <div
                data-testid="director-grounding-summary"
                className={`rounded-lg px-2.5 py-1.5 border text-[11px] flex flex-col gap-0.5 ${
                  activeProposal.grounding.ok
                    ? "bg-[var(--accent-success-soft)] border-[var(--accent-success-border)] text-[var(--accent-success-ink)]"
                    : "bg-[var(--accent-amber-soft)] border-[var(--accent-amber-border)] text-[var(--accent-amber-ink)]"
                }`}
              >
                <div className="font-medium tabular-nums">{activeProposal.grounding.summary}</div>
                {activeProposal.grounding.warnings.slice(0, 3).map((warn, idx) => (
                  <div key={idx} className="opacity-90">
                    • {warn}
                  </div>
                ))}
              </div>
            )}
          </div>

          <div key={tab} className="panel-scroll aivora-panel-swap flex-1 p-5 flex flex-col gap-4">
            {inspection?.merge && (
              <DirectorFieldConflictsPanel
                merge={inspection.merge}
                shotFieldChoices={shotFieldChoices}
                onChangeChoice={(key, choice) =>
                  setShotFieldChoices((prev) => ({ ...prev, [key]: choice }))
                }
              />
            )}

            <DirectorNormalizationsPanel items={normalizationItems} />

            {characterIssues.length > 0 && (
              <DirectorCharacterDisambiguationPanel
                issues={characterIssues}
                resolutions={characterResolutions}
                validationPassed={Boolean(inspection?.characterValidationPassed)}
                validationError={inspection?.characterValidationError ?? null}
                revalidating={inspectLoading}
                onChangeResolution={(name, nextChoice) =>
                  setCharacterResolutions((prev) => ({ ...prev, [name]: nextChoice }))
                }
                onRevalidate={() => void runInspect(characterResolutions)}
              />
            )}

            {inspection?.dialogueStatus && inspection.dialogueStatus.items.length > 0 && tab !== "review" && (
              <DirectorDialogueAdaptationPanel dialogueStatus={inspection.dialogueStatus} />
            )}

            {tab === "outline" && <DirectorProposalOutlinePanel proposal={activeProposal} />}

            {tab === "shots" && (
              <>
                {activeProposal.skillTrace && <TraceBanner trace={activeProposal.skillTrace} />}
                {activeProposal.scenes.map((scene, sIdx) => {
                  const scenePaid = scene.shots.filter(
                    (sh) => (sh.videoPlanMode ?? "paid_video") === "paid_video",
                  ).length;
                  return (
                    <div
                      key={`${scene.title}-${sIdx}`}
                      className="shrink-0 rounded-lg bg-[var(--bg-inset)] border border-[var(--border-subtle)] overflow-hidden"
                    >
                      <div className="px-3.5 py-2.5 bg-[var(--bg-elevated)] border-b border-[var(--border-subtle)] flex items-center justify-between gap-2">
                        <span className="text-[13px] font-semibold text-[var(--text-primary)]">
                          {scene.title}
                        </span>
                        <span className="text-[11px] text-[var(--text-muted)] tabular-nums shrink-0">
                          {scene.shots.length} 剪辑镜 · {scenePaid} 付费视频镜
                        </span>
                      </div>
                      <div className="divide-y divide-[var(--border-subtle)]">
                        {scene.shots.map((rawShot, idx) => {
                          const shot = rawShot as DirectorProposedShotExtra;
                          const flatIdx = runningFlatIdx++;
                          const matched = matchedMap.get(flatIdx);
                          const origNum = matched ? matched.orderIndex + 1 : null;
                          const promptChanged = matched
                            ? matched.visualPrompt.trim() !== shot.visualPrompt.trim()
                            : false;
                          const isStill = shot.videoPlanMode === "still_motion";
                          const unconfirmed = shot.speakerStatus === "unconfirmed";

                          return (
                            <div key={`${shot.title}-${idx}`} className="p-3 flex flex-col gap-1 text-[12px]">
                              <div className="flex items-center justify-between gap-2">
                                <span className="font-medium text-[var(--text-primary)] flex flex-wrap items-center gap-1.5 min-w-0">
                                  <Film className="w-3.5 h-3.5 text-[var(--accent-primary-text)] shrink-0" />
                                  <span className="truncate">{shot.title}</span>
                                  {shot.keyBeat && (
                                    <span
                                      title={shot.keyBeatReason || "关键动作/反应/道具节拍，已防误合并"}
                                      className="px-1.5 py-0.5 rounded bg-[var(--accent-success-soft)] border border-[var(--accent-success-border)] text-[10px] text-[var(--accent-success-text)] inline-flex items-center gap-0.5 shrink-0"
                                    >
                                      <Star className="w-2.5 h-2.5" />
                                      关键节拍
                                    </span>
                                  )}
                                  {isStill && (
                                    <span className="px-1.5 py-0.5 rounded bg-[var(--bg-surface)] border border-[var(--border-subtle)] text-[10px] text-[var(--text-muted)] shrink-0">
                                      静帧推拉
                                    </span>
                                  )}
                                  {matched ? (
                                    <span
                                      data-testid={`proposal-diff-matched-${flatIdx}`}
                                      className="px-1.5 py-0.5 rounded bg-[var(--accent-success-soft)] border border-[var(--accent-success-border)] text-[10px] text-[var(--accent-success-text)] shrink-0"
                                    >
                                      保留原镜 {String(origNum).padStart(2, "0")}
                                      {promptChanged ? "（画面将更新）" : ""}
                                    </span>
                                  ) : (
                                    <span
                                      data-testid={`proposal-diff-new-${flatIdx}`}
                                      className="px-1.5 py-0.5 rounded bg-[var(--accent-primary-soft)] border border-[var(--accent-primary-border)] text-[10px] text-[var(--accent-primary-text)] shrink-0"
                                    >
                                      新增镜头
                                    </span>
                                  )}
                                </span>
                                <span className="text-[11px] text-[var(--text-secondary)] shrink-0 tabular-nums">
                                  {shot.scale} · {shot.cameraMove} · {shot.durationSec}s
                                </span>
                              </div>

                              {shot.normalizationWarnings?.map((warning, wIdx) => (
                                <div
                                  key={wIdx}
                                  data-testid={`shot-normalization-warning-${flatIdx}-${wIdx}`}
                                  className="text-[11px] text-[var(--accent-amber-text)] font-medium"
                                >
                                  参数规范化差异：{warning}
                                </div>
                              ))}

                              {shot.creativeRationale && (
                                <div className="text-[11px] text-[var(--text-secondary)]">
                                  本地合镜理由：{shot.creativeRationale}
                                </div>
                              )}

                              {(shot.sourceExcerpt || shot.sourceSpan) && (
                                <div className="text-[11px] text-[var(--text-muted)] italic">
                                  {shot.sourceSpan
                                    ? `原文第 ${shot.sourceSpan.paragraphStart + 1}${
                                        shot.sourceSpan.paragraphEnd > shot.sourceSpan.paragraphStart
                                          ? `–${shot.sourceSpan.paragraphEnd + 1}`
                                          : ""
                                      } 段`
                                    : "原文"}
                                  {shot.sourceExcerpt ? `：「${shot.sourceExcerpt}」` : ""}
                                </div>
                              )}

                              <p className="text-[11px] text-[var(--text-secondary)] leading-relaxed">
                                {shot.visualPrompt}
                              </p>

                              {shot.dialogueTurns && shot.dialogueTurns.length > 1 ? (
                                <div
                                  data-testid={`shot-dialogue-turns-${flatIdx}`}
                                  className="rounded bg-[var(--bg-surface)] border border-[var(--border-subtle)] px-2 py-1 text-[11px] text-[var(--accent-success-text)] flex flex-col gap-0.5"
                                >
                                  {shot.dialogueTurns.map((turn) => (
                                    <div key={turn.id}>
                                      {turn.speaker || "说话人待确认"}：{turn.text}
                                    </div>
                                  ))}
                                </div>
                              ) : (
                                shot.dialogue && (
                                  <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                                    <span
                                      className={
                                        unconfirmed
                                          ? "text-[var(--accent-amber-text)] font-medium"
                                          : "text-[var(--accent-success-text)]"
                                      }
                                    >
                                      台词（{unconfirmed ? "待确认说话人" : shot.speaker || "旁白"}）：
                                      {shot.dialogue}
                                    </span>
                                    {unconfirmed && (
                                      <span className="px-1.5 py-0.5 rounded bg-[var(--accent-amber-soft)] border border-[var(--accent-amber-border)] text-[10px] text-[var(--accent-amber-ink)] inline-flex items-center gap-0.5">
                                        <ShieldAlert className="w-2.5 h-2.5" />
                                        配音前需确认说话人
                                      </span>
                                    )}
                                  </div>
                                )
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </>
            )}

            {tab === "review" && (
              <DirectorProposalReviewPanel
                proposal={activeProposal}
                dialogueStatus={inspection?.dialogueStatus}
              />
            )}
          </div>

          <div className="min-h-14 py-2.5 px-5 border-t border-[var(--border-subtle)] flex flex-col gap-2 shrink-0">
            <div className="flex flex-col gap-1.5">
              {hasNormalizations && (
                <label className="flex items-center gap-2 text-[11px] text-[var(--accent-amber-text)] cursor-pointer select-none">
                  <input
                    data-testid="accept-normalizations"
                    type="checkbox"
                    checked={acceptNormalizations}
                    onChange={(event) => setAcceptNormalizations(event.target.checked)}
                    className="accent-[#f59e0b]"
                  />
                  <span>已核对不支持的景别/运镜/时长原值与替代值，确认按规范化结果采纳</span>
                </label>
              )}

              {needsDialogueAdaptationApproval && !hasWrongSpeaker && (
                <label className="flex items-center gap-2 text-[11px] text-[var(--accent-amber-text)] cursor-pointer select-none">
                  <input
                    data-testid="checkbox-allow-dialogue-adaptation"
                    type="checkbox"
                    checked={allowDialogueAdaptation}
                    onChange={(e) => setAllowDialogueAdaptation(e.target.checked)}
                    className="accent-[#f59e0b]"
                  />
                  <span>
                    {inspection?.dialogueStatus.hasInvalidatedApprovals
                      ? "已知晓原对白改编批准已失效，已重新核对差异并明确确认本次改编"
                      : "我已核对审片中的对白改编/跨镜拆句差异，明确同意本次改编"}
                  </span>
                </label>
              )}

              {hasEndingUncoveredError && (
                <label
                  data-testid="label-override-incomplete-ending"
                  className="flex items-center gap-2 text-[11px] text-[var(--accent-amber-text)] cursor-pointer select-none"
                >
                  <input
                    type="checkbox"
                    data-testid="checkbox-override-incomplete-ending"
                    checked={allowIncompleteEnding}
                    onChange={(e) => setAllowIncompleteEnding(e.target.checked)}
                    className="accent-[#f59e0b]"
                  />
                  <span>审片提示结尾未覆盖：已知晓漏拍风险，仍强制采纳并在分镜页手补收尾镜</span>
                </label>
              )}
            </div>

            <div className="flex items-center justify-end gap-2.5">
              <button type="button" className="btn-secondary" disabled={directorLoading} onClick={close}>
                放弃提案
              </button>
              <button
                type="button"
                data-testid="accept-director-proposal"
                disabled={acceptDisabled}
                onClick={() => void handleAccept()}
                className="btn-primary"
              >
                <CheckCircle2 className="w-3.5 h-3.5" />
                <span>
                  {directorLoading
                    ? "正在写入分镜…"
                    : isDifferentActiveEpisode && targetEpTitle
                      ? `采纳并写入「${targetEpTitle}」`
                      : "采纳提案并进入分镜"}
                </span>
              </button>
            </div>
          </div>
        </>
      )}
    </ModalShell>
  );
}
