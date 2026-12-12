import { buildScreenplayWritingPrompt, normalizeScreenplayDraft, SCREENPLAY_WRITER_SYSTEM, type ScreenplayDraftInput } from "../../shared/screenplay-writing";
import { isCreativeBriefOnly } from "../../shared/story-intake";
import type { DirectorSplitInput, DirectorSplitResult } from "../../shared/director-web-handoff";
import type { ProjectWorkspace } from "../../shared/types/domain";
import type { DirectorProposal, DirectorProposedAsset, DirectorProposedScene } from "../../shared/types/jobs";
import type {
  ActionPolishProposal,
  ScreenwriterOutlineProposal,
  ScreenwriterSceneDraft,
  ScriptReviewReport,
} from "../../shared/types/story-pipeline";
import type { OAuthManager } from "../auth/auth-manager";
import {
  checkMultiCallTextBudgetHeadroom,
  runBudgetedTextModelCall,
  type BudgetedTextCallResult,
} from "../jobs/paid-text-service";
import type { GlobalConfigStore } from "../storage/global-store";
import { getLatestDirectorUndoToken } from "../storage/project-maintenance";
import type { ProjectStore } from "../storage/project-store";
import { runActionPolishProposal } from "./action-polish";
import {
  applyDirectorProposalToDb,
  applyScreenwriterOutlineToDb,
  undoDirectorApplyInDb,
  type ApplyDirectorResult,
} from "./director-apply";
import { finalizeDirectorProposal, MAX_SHOTS_PER_SCENE } from "./director-grounding";
import {
  alignShotSourceSpan,
  buildDirectorUserPrompt,
  buildOfflineDirectorProposal,
  DIRECTOR_SKILL_VERSION,
  DIRECTOR_SYSTEM_PROMPT,
  parseDirectorProposalJson,
  sanitizeDirectorProposal,
} from "./director-prompt";
import { runPerformanceSheetProposal } from "./performance-sheet";
import { stampDirectorProposalSnapshot } from "./proposal-snapshot";
import { buildScreenwriterOutline, splitNovelParagraphs } from "./screenwriter-outline";
import { reviewProposalAgainstScript, reviewWorkspaceEpisode } from "./script-reviewer";

import { AntigravityDirector } from "./antigravity-director";
import { DirectorWebHandoff } from "./director-web-handoff";
import { resolveDirectorSplitGate } from "./director-auth-guard";

export class DirectorService {
  private readonly webHandoff = new DirectorWebHandoff();
  private readonly antigravity = new AntigravityDirector();
  constructor(
    private readonly projects: ProjectStore,
    private readonly globalConfig: GlobalConfigStore,
    private readonly oauth: OAuthManager,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  getLatestUndoToken(projectId: string, episodeId: string): string | null {
    return this.projects.withProjectDb(projectId, (db) =>
      getLatestDirectorUndoToken(db, episodeId),
    );
  }

  /**
   * Step 1 (`screenwriter-outline@1.0.0`): Pre-splits a long novel or episode text
   * into ordered episodes & scenes with exact paragraph spans and canonical cast/scene bible.
   */
  proposeScreenwriterOutline(input: {
    projectId: string;
    rawText: string;
    defaultTitle?: string;
  }): { ok: boolean; outline?: ScreenwriterOutlineProposal; message: string } {
    const ws = this.projects.openProject(input.projectId);
    if (!input.rawText.trim()) {
      return { ok: false, message: "请先粘贴小说原文或剧本正文" };
    }
    if (isCreativeBriefOnly(input.rawText)) return { ok: false, message: "这是创意要求，请先在「从创意写剧本」里生成正文。" };
    const outline = buildScreenwriterOutline({
      rawText: input.rawText,
      defaultTitle: input.defaultTitle,
      existingAssets: ws.assets,
    });
    return {
      ok: true,
      outline,
      message: `编剧预分场已就绪：${outline.skillTrace.outputSummary}`,
    };
  }

  applyScreenwriterOutline(input: {
    projectId: string;
    outline: ScreenwriterOutlineProposal;
    replaceEmptyFirstEpisode?: boolean;
    replaceEpisodeId?: string | null;
    expectedScriptText?: string;
  }): { ok: boolean; workspace?: ProjectWorkspace; createdEpisodeIds: string[]; message: string } {
    return applyScreenwriterOutlineToDb(this.projects, input);
  }

  private async runConfiguredTextModel(input: {
    projectId: string;
    shotId?: string | null;
    purpose: string;
    systemPrompt: string;
    userPrompt: string;
    maxOutputTokens?: number;
  }): Promise<BudgetedTextCallResult> {
    return runBudgetedTextModelCall(
      {
        projects: this.projects,
        globalConfig: this.globalConfig,
        oauth: this.oauth,
        fetcher: this.fetcher,
      },
      input,
    );
  }

  async proposeScreenplayDraft(input: ScreenplayDraftInput): Promise<{ ok: boolean; scriptText?: string; message: string }> {
    if (typeof input.brief !== "string" || input.brief.trim().length < 4 || input.brief.length > 8000 ||
        !Number.isInteger(input.targetSec) || input.targetSec < 15 || input.targetSec > 900) {
      return { ok: false, message: "请填写创意，并设置 15 到 900 秒的目标片长。" };
    }
    const workspace = this.projects.openProject(input.projectId);
    const episode = workspace.episodes.find((e) => e.id === input.episodeId);
    if (!episode || episode.scriptText !== input.expectedScriptText) {
      return { ok: false, message: "分集正文已修改，请重新打开写剧本。" };
    }
    try {
      const result = await this.runConfiguredTextModel({
        projectId: input.projectId,
        purpose: `编剧草稿：${episode.title}`,
        systemPrompt: SCREENPLAY_WRITER_SYSTEM,
        userPrompt: buildScreenplayWritingPrompt(input.brief, input.targetSec, workspace.project.stylePreset),
        maxOutputTokens: 6144,
      });
      if (!result.ok) return { ok: false, message: result.message };
      const current = this.projects.openProject(input.projectId).episodes.find((e) => e.id === input.episodeId);
      if (current?.scriptText !== input.expectedScriptText) return { ok: false, message: "生成期间分集正文已修改，请重新打开写剧本。" };
      return { ok: true, scriptText: normalizeScreenplayDraft(result.rawText, input.brief, input.targetSec),
        message: "剧本草稿已生成，尚未写入项目。" };
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : "剧本生成失败，原稿未修改。" };
    }
  }

  /**
   * 3-Step Lightweight Chain (`分集编剧 → 导演分镜 → 原文审片`):
   * Runs per-scene generation for long episodes so 40-shot single-scene failures never wipe out a chapter.
   */
  async proposeSplit(input: DirectorSplitInput): Promise<DirectorSplitResult> {
    if (input.antigravity?.kind === "cancel") return this.antigravity.run(input, () => this.projects.openProject(input.projectId));
    const ws = this.projects.openProject(input.projectId);
    const ep = ws.episodes.find((e) => e.id === input.episodeId);
    if (!ep) return { ok: false, message: "找不到指定分集" };
    if (!ep.scriptText.trim()) return { ok: false, message: "当前分集剧本为空，请先写剧本或粘贴小说" };

    if (isCreativeBriefOnly(ep.scriptText)) {
      return { ok: false, message: "当前只有创意，还没有可拆镜的剧本。请先使用「从创意写剧本」。" };
    }
    if (input.antigravity) return this.antigravity.run(input, () => this.projects.openProject(input.projectId));
    if (input.webHandoff) return this.webHandoff.run(ws, input);

    const softTarget = Math.max(4, Math.min(40, input.softTargetShotsPerScene ?? MAX_SHOTS_PER_SCENE));
    const paragraphs = splitNovelParagraphs(ep.scriptText);
    const savedEpisodeScenes = ws.scenes
      .filter((sc) => sc.episodeId === ep.id)
      .sort((a, b) => a.orderIndex - b.orderIndex);
    const hasValidSavedPartition =
      savedEpisodeScenes.length > 0 &&
      paragraphs.length > 0 &&
      savedEpisodeScenes[0]!.paragraphStart === 0 &&
      savedEpisodeScenes[savedEpisodeScenes.length - 1]!.paragraphEnd === paragraphs.length - 1 &&
      savedEpisodeScenes.every((sc, idx) =>
        sc.paragraphEnd >= sc.paragraphStart &&
        (idx === 0 || sc.paragraphStart === savedEpisodeScenes[idx - 1]!.paragraphEnd + 1),
      );
    const persistedSceneDrafts: ScreenwriterSceneDraft[] | undefined =
      input.sceneDrafts && input.sceneDrafts.length > 0
        ? input.sceneDrafts
        : hasValidSavedPartition
          ? savedEpisodeScenes.map((sc) => ({
              id: sc.id,
              title: sc.title,
              locationName:
                ws.assets.find((a) => a.id === sc.locationAssetId)?.name ?? "",
              summary: sc.summary,
              paragraphStart: sc.paragraphStart,
              paragraphEnd: sc.paragraphEnd,
              charCount: paragraphs
                .slice(sc.paragraphStart, sc.paragraphEnd + 1)
                .reduce((acc, p) => acc + p.replace(/\s+/g, "").length, 0),
              estimatedShots: Math.max(1, sc.paragraphEnd - sc.paragraphStart + 1),
              warnings: [],
            }))
          : undefined;

    const snap = this.globalConfig.getSnapshot();
    const gate = resolveDirectorSplitGate(snap, input.mode);
    if (gate.action === "block") {
      return { ok: false, errorCode: gate.errorCode, message: gate.message };
    }
    if (gate.action === "run_offline") {
      const proposal = stampDirectorProposalSnapshot(
        ws,
        ep.id,
        buildOfflineDirectorProposal(ep.title, ep.scriptText, {
          existingAssets: ws.assets,
          softTargetShotsPerScene: softTarget,
          sceneDrafts: persistedSceneDrafts,
        }),
      );
      return {
        ok: true,
        proposal,
        message: "已生成本地规则拆镜预览（非 AI 模型；配置并登录剧本模型后将调用真实 AI）",
      };
    }

    const outline = buildScreenwriterOutline({
      rawText: ep.scriptText,
      defaultTitle: ep.title,
      existingAssets: ws.assets,
    });
    const sceneDrafts =
      persistedSceneDrafts && persistedSceneDrafts.length > 0
        ? persistedSceneDrafts
        : outline.episodes.flatMap((e) => e.scenes);

    const knownCharacters = [
      ...new Set([
        ...ws.assets.filter((a) => a.kind === "character").map((a) => a.name),
        ...outline.assets.filter((a) => a.kind === "character").map((a) => a.name),
      ]),
    ];
    const knownScenes = [
      ...new Set([
        ...ws.assets.filter((a) => a.kind === "scene").map((a) => a.name),
        ...outline.assets.filter((a) => a.kind === "scene").map((a) => a.name),
      ]),
    ];

    const hasCustomOrSavedDrafts = Boolean(persistedSceneDrafts && persistedSceneDrafts.length > 0);
    const effectiveScreenwriterTrace = hasCustomOrSavedDrafts
      ? {
          ...outline.skillTrace,
          outputSummary: `1 集 · ${sceneDrafts.length} 场（沿用已确认场次边界）`,
        }
      : outline.skillTrace;

    try {
      const shouldChunkByScene =
        sceneDrafts.length > 1 && (hasCustomOrSavedDrafts || ep.scriptText.length > 1600);
      let providerSummary = "";
      const collectedScenes: DirectorProposedScene[] = [];
      const collectedAssets: DirectorProposedAsset[] = outline.assets.map((a) => ({
        kind: a.kind,
        name: a.name,
        description: a.description,
      }));

      if (!shouldChunkByScene) {
        const userPrompt = buildDirectorUserPrompt({
          episodeTitle: ep.title,
          scriptText: ep.scriptText,
          aspectRatio: ws.project.aspectRatio,
          knownCharacters,
          knownScenes,
          sceneRangeLabel: `${ep.title}（第 1–${paragraphs.length} 段）`,
          softTargetShotsPerScene: softTarget,
        });
        const aiRes = await this.runConfiguredTextModel({
          projectId: input.projectId,
          purpose: `导演拆镜：${ep.title}`,
          systemPrompt: DIRECTOR_SYSTEM_PROMPT,
          userPrompt,
          maxOutputTokens: 8192,
        });
        if (!aiRes.ok) return { ok: false, message: aiRes.message };
        providerSummary = aiRes.providerSummary;
        const parsed = parseDirectorProposalJson(aiRes.rawText, providerSummary);
        for (const sc of parsed.scenes) {
          collectedScenes.push({
            ...sc,
            shots: sc.shots.map((sh) => ({
              ...sh,
              sourceSpan: alignShotSourceSpan(sh, paragraphs, 0, Math.max(0, paragraphs.length - 1)),
            })),
          });
        }
        collectedAssets.push(...parsed.assets);
      } else {
        const markedParagraphs = splitNovelParagraphs(ep.scriptText, true);
        const activeChunks: Array<{ scDraft: ScreenwriterSceneDraft; rangeLabel: string; userPrompt: string }> = [];
        for (let i = 0; i < sceneDrafts.length; i++) {
          const scDraft = sceneDrafts[i]!;
          const chunkParas = markedParagraphs.slice(scDraft.paragraphStart, scDraft.paragraphEnd + 1);
          const hasBody = chunkParas.some(
            (p) => !/^第\s*[零一二三四五六七八九十百千万0-9]+\s*[章回卷节篇场幕集]/.test(p),
          );
          if (!hasBody) continue;
          const sliceText = chunkParas.join("\n");
          const rangeLabel = `第 ${i + 1}/${sceneDrafts.length} 场「${scDraft.title}」（原文第 ${scDraft.paragraphStart + 1}–${scDraft.paragraphEnd + 1} 段）`;
          const userPrompt = buildDirectorUserPrompt({
            episodeTitle: ep.title,
            scriptText: sliceText,
            aspectRatio: ws.project.aspectRatio,
            knownCharacters,
            knownScenes,
            sceneRangeLabel: rangeLabel, paragraphOffset: scDraft.paragraphStart, previousSceneTail: paragraphs[scDraft.paragraphStart - 1],
            softTargetShotsPerScene: softTarget,
          });
          activeChunks.push({ scDraft, rangeLabel, userPrompt });
        }

        const headroom = checkMultiCallTextBudgetHeadroom(
          { projects: this.projects, globalConfig: this.globalConfig },
          {
            projectId: input.projectId,
            promptLengths: activeChunks.map((c) => DIRECTOR_SYSTEM_PROMPT.length + c.userPrompt.length),
            purposeLabel: `逐场导演拆镜（${ep.title}）`,
            maxOutputTokens: 8192,
          },
        );
        if (!headroom.ok) return { ok: false, message: headroom.message };

        for (const { scDraft, rangeLabel, userPrompt } of activeChunks) {
          try {
            const aiRes = await this.runConfiguredTextModel({
              projectId: input.projectId,
              purpose: `逐场拆镜：${rangeLabel}`,
              systemPrompt: DIRECTOR_SYSTEM_PROMPT,
              userPrompt,
              maxOutputTokens: 8192,
            });
            if (!aiRes.ok) return { ok: false, message: aiRes.message };
            providerSummary = aiRes.providerSummary;
            const parsed = parseDirectorProposalJson(aiRes.rawText, providerSummary);
            // Flatten multi-scene AI output back into this single disjoint scDraft interval to preserve exact partition invariants
            const mergedShots = parsed.scenes.flatMap((sc) =>
              sc.shots.map((sh) => ({
                ...sh,
                sourceSpan: alignShotSourceSpan(
                  sh,
                  paragraphs,
                  scDraft.paragraphStart,
                  scDraft.paragraphEnd,
                ),
              })),
            );
            if (mergedShots.length > 0) {
              collectedScenes.push({
                title: parsed.scenes[0]?.title || scDraft.title,
                locationName: parsed.scenes[0]?.locationName ?? scDraft.locationName,
                summary: parsed.scenes[0]?.summary || scDraft.summary,
                paragraphStart: scDraft.paragraphStart,
                paragraphEnd: scDraft.paragraphEnd,
                shots: mergedShots,
              });
            }
            collectedAssets.push(...parsed.assets);
          } catch (scErr) {
            const detail = scErr instanceof Error ? scErr.message : "返回格式异常";
            return {
              ok: false,
              message: `逐场拆镜在 ${rangeLabel} 失败（${detail}）。建议在「长小说预分场」中将该场拆小后重试，不影响其他场次原文。`,
            };
          }
        }
      }

      if (collectedScenes.length === 0) {
        return {
          ok: false,
          message: "当前分集仅有章节/场次标题，缺少正文段落，请补充正文后再执行拆镜。",
        };
      }

      // Deduplicate assets by kind+name
      const dedupAssets: DirectorProposedAsset[] = [];
      const seenAsset = new Set<string>();
      for (const a of collectedAssets) {
        const key = `${a.kind}:${a.name.trim()}`;
        if (!a.name.trim() || seenAsset.has(key)) continue;
        seenAsset.add(key);
        dedupAssets.push(a);
      }

      const rawProposal: DirectorProposal = {
        sourceMode: "ai",
        providerSummary,
        softTargetShotsPerScene: softTarget,
        assets: dedupAssets,
        scenes: collectedScenes,
      };
      const sanitized = sanitizeDirectorProposal(rawProposal, ep.scriptText, ws.assets);
      const finalized = finalizeDirectorProposal(sanitized, ep.scriptText, softTarget);
      const allShots = finalized.scenes.flatMap((s) => s.shots);
      const paidCount = allShots.filter((s) => (s.videoPlanMode ?? "paid_video") === "paid_video").length;
      const withTraces: DirectorProposal = {
        ...finalized,
        screenwriterTrace: effectiveScreenwriterTrace,
        skillTrace: {
          skillId: "director-split",
          skillName: "导演分镜",
          skillVersion: DIRECTOR_SKILL_VERSION,
          sourceMode: "ai",
          providerSummary,
          inputRangeLabel: `${ep.title} · ${finalized.scenes.length} 场（共 ${paragraphs.length} 段）`,
          outputSummary: `剪辑 ${allShots.length} 镜（需付费视频 ${paidCount} 镜 · 静帧推拉 ${allShots.length - paidCount} 镜 · 软目标 ${softTarget} 镜/场）`,
          warnings: finalized.grounding?.warnings ?? [],
          executedAt: new Date().toISOString(),
        },
      };
      const reviewReport = reviewProposalAgainstScript({
        proposal: withTraces,
        scriptText: ep.scriptText,
        existingAssets: ws.assets,
        episodeTitle: ep.title,
      });
      const proposal = stampDirectorProposalSnapshot(ws, ep.id, {
        ...withTraces,
        reviewReport,
      });
      return {
        ok: true,
        proposal,
        message: `三步提案已就绪（${proposal.scenes.length} 场 · ${allShots.length} 镜 · ${reviewReport.summary}）`,
      };
    } catch (err) {
      return {
        ok: false,
        message: err instanceof Error ? err.message : "导演拆镜调用失败",
      };
    }
  }

  applyProposal(input: {
    projectId: string;
    episodeId: string;
    proposal: DirectorProposal;
    allowIncompleteEnding?: boolean;
  }): ApplyDirectorResult {
    return applyDirectorProposalToDb(this.projects, input);
  }

  undoApply(input: {
    projectId: string;
    undoToken: string;
  }): { ok: boolean; workspace?: ProjectWorkspace; message: string } {
    return undoDirectorApplyInDb(this.projects, input);
  }

  reviewEpisode(input: {
    projectId: string;
    episodeId: string;
    softTargetShotsPerScene?: number;
  }): { ok: boolean; report?: ScriptReviewReport; message: string } {
    try {
      const ws = this.projects.openProject(input.projectId);
      const report = reviewWorkspaceEpisode({
        workspace: ws,
        episodeId: input.episodeId,
        softTargetShotsPerScene: input.softTargetShotsPerScene,
      });
      return { ok: true, report, message: report.summary };
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : "原文审片失败" };
    }
  }

  /**
   * On-demand single-shot action refinement (proposal-only, never mutates shot without confirmation).
   */
  async proposeActionPolish(input: {
    projectId: string;
    shotId: string;
  }): Promise<{ ok: boolean; proposal?: ActionPolishProposal; message: string }> {
    return runActionPolishProposal({
      workspace: this.projects.openProject(input.projectId),
      shotId: input.shotId,
      modelCenter: this.globalConfig.getSnapshot(),
      runTextModel: (req) => this.runConfiguredTextModel(req),
    });
  }

  async proposePerformanceSheet(input: {
    projectId: string;
    shotId: string;
    profile?: import("../../shared/types/performance-sheet").PerformanceProfile;
  }) {
    const workspace = this.projects.openProject(input.projectId);
    return runPerformanceSheetProposal({
      workspace,
      shotId: input.shotId,
      profile: input.profile,
      hasScriptRouting: Boolean(this.globalConfig.getSnapshot().routing.script),
      runTextModel: (req) => this.runConfiguredTextModel(req),
    });
  }
}
