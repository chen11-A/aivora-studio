import { directorCatalog, directorScope, guardAgent } from "./director-outbound";
import { DirectorChangeKindError } from "./director-normalizations";
import { checkOutboundAccess } from "../jobs/outbound-check";
import { assertOutboundRights } from "../storage/outbound-rights";
import { prepareAuthorizedStoryContext } from "./authorized-story-context";
import { isCreativeBriefOnly } from "../../shared/story-intake";

import type { DirectorRequestRecord } from "../../shared/director-v33-types";
import type { DirectorSplitInput, DirectorSplitResult } from "../../shared/director-web-handoff";

import type { DirectorProposal, DirectorProposedAsset, DirectorProposedScene } from "../../shared/types/jobs";
import type { ScreenwriterSceneDraft } from "../../shared/types/story-pipeline";

import { checkMultiCallTextBudgetHeadroom, runBudgetedTextModelCall, type BudgetedTextCallResult } from "../jobs/paid-text-service";
import type { GlobalConfigStore } from "../storage/global-store";

import type { ProjectStore } from "../storage/project-store";

import { prepareActiveSkill, SkillSelectionChanged } from "./active-skills";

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

import { stampDirectorProposalSnapshot } from "./proposal-snapshot";

import { buildScreenwriterOutline, splitNovelParagraphs } from "./screenwriter-outline";
import { reviewProposalAgainstScript } from "./script-reviewer";
import { AntigravityDirector } from "./antigravity-director";
import { DirectorWebHandoff } from "./director-web-handoff";
import { resolveDirectorSplitGate } from "./director-auth-guard";
import { recordDirectorEvidence, saveDirectorProposalBaseline } from "./director-proposal-baseline";
import {
  assertChunkSceneReferences,
  DirectorSceneCache,
  mergeChunkScenes,
  preserveChunkBoundary,
  reusableScenePrefix,
  sceneChunkRequest,
} from "./director-scene-chunks";

export async function proposeDirectorSplit(deps: {
  projects: ProjectStore;
  globalConfig: GlobalConfigStore;
  antigravity: AntigravityDirector;
  webHandoff: DirectorWebHandoff;
  activeSceneRuns: Set<string>;
  runConfiguredTextModel: (request: Parameters<typeof runBudgetedTextModelCall>[1]) => Promise<BudgetedTextCallResult>;
}, input: DirectorSplitInput): Promise<DirectorSplitResult> {
  if (input.antigravity?.kind === "cancel") return deps.antigravity.run(input, () => deps.projects.openProject(input.projectId));
  const ws = deps.projects.openProject(input.projectId);
  const ep = ws.episodes.find((e) => e.id === input.episodeId);
  if (!ep) return { ok: false, message: "找不到指定分集" };
  if (!ep.scriptText.trim()) return { ok: false, message: "当前分集剧本为空，请先写剧本或粘贴小说" };

  if (
    ep.contentMode === "idea" ||
    ((!ep.contentMode || ep.contentMode === "legacy") && isCreativeBriefOnly(ep.scriptText))
  ) {
    return { ok: false, message: "当前只有创意，还没有可拆镜的剧本。请先使用「从创意写剧本」。" };
  }
  if (input.facts && (input.mode !== "ai" || input.antigravity || input.webHandoff ||
      input.facts.beforeOrder == null || !Number.isSafeInteger(input.facts.beforeOrder) ||
      input.facts.shotId !== ws.shots.filter(sh => sh.episodeId === ep.id)
        .sort((a, b) => a.orderIndex - b.orderIndex)[0]?.id)) {
    return { ok: false, message: "请为本集 AI 拆镜重新选择开场前的故事事实和时间点。" };
  }
  if (input.antigravity) {
    const result = await deps.antigravity.run(input, () => deps.projects.openProject(input.projectId), guardAgent(deps.projects, ws, ep.id));
    if (result.proposal) saveDirectorProposalBaseline(deps.projects, ws, result.proposal);
    return result;
  }
  if (input.webHandoff) {
    if (input.webHandoff.kind === "prepare") {
      try {
        deps.projects.withProjectDb(input.projectId, db =>
          assertOutboundRights(db, input.projectId, directorScope(ws, ep.id)));
      } catch (err) { return { ok: false, message: (err as Error).message }; }
    }
    const result = deps.webHandoff.run(ws, input);
    if (result.proposal) saveDirectorProposalBaseline(deps.projects, ws, result.proposal);
    return result;
  }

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

  if (input.sceneDrafts?.length && input.sceneDrafts.some((d, index, all) =>
    !Number.isInteger(d.paragraphStart) || !Number.isInteger(d.paragraphEnd) ||
    d.paragraphStart < 0 || d.paragraphEnd < d.paragraphStart || d.paragraphEnd >= paragraphs.length ||
    d.paragraphStart !== (index === 0 ? 0 : all[index - 1]!.paragraphEnd + 1) ||
    (index === all.length - 1 && d.paragraphEnd !== paragraphs.length - 1))) {
    return { ok: false, message: "分场须从首段到末段连续覆盖本集，每段只能出现一次。请重新核对分场。" };
  }
  const snap = deps.globalConfig.getSnapshot();
  const gate = resolveDirectorSplitGate(snap, input.mode);
  if (gate.action === "block") {
    return { ok: false, errorCode: gate.errorCode, message: gate.message };
  }
  if (gate.action === "run_offline") {
    const offlineOpt = input.offlineOption;
    const proposal = stampDirectorProposalSnapshot(
      ws,
      ep.id,
      buildOfflineDirectorProposal(ep.title, ep.scriptText, {
        existingAssets: ws.assets,
        softTargetShotsPerScene: softTarget,
        sceneDrafts: persistedSceneDrafts,
        offlineOption: offlineOpt,
        contentMode: ep.contentMode,
      }),
    );
    saveDirectorProposalBaseline(deps.projects, ws, proposal);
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
    const context = prepareAuthorizedStoryContext(deps.projects, input.projectId, input.facts, true);
    const shouldChunkByScene = sceneDrafts.length > 1 &&
      (hasCustomOrSavedDrafts || ep.scriptText.length > 1600);
    let providerSummary = "";
    const collectedScenes: DirectorProposedScene[] = [];
    const collectedAssets: DirectorProposedAsset[] = outline.assets.map((a) => ({
      kind: a.kind,
      name: a.name,
      description: a.description,
    }));

    const { skill: activeStoryboardSkill, assertCurrent: checkSkill } = prepareActiveSkill(ws.dirPath, "storyboard");
    const requests: DirectorRequestRecord[] = [];
    const template = activeStoryboardSkill && {
      id: activeStoryboardSkill.id, name: activeStoryboardSkill.name,
      version: activeStoryboardSkill.version, sha256: activeStoryboardSkill.sha256,
    };
    const directorBinding = () => {
      const route = deps.globalConfig.getSnapshot().routing.script;
      return { route, generation: route && deps.globalConfig.identity.generation(route.source, route.sourceId) };
    };
    const originalBinding = directorBinding();
    const catalog = directorCatalog(snap);
    const scope = directorScope(ws, ep.id);
    const outbound = checkOutboundAccess(deps.projects, deps.globalConfig, input.projectId, snap.routing.script!, scope);
    const checkCurrent = (sending = true) => {
      if (sending && catalog !== directorCatalog(deps.globalConfig.getSnapshot()))
        throw Error("导演目录依据已变化，请核对后续场次。已完成场次保留。");
      checkOutboundAccess(deps.projects, deps.globalConfig, input.projectId, snap.routing.script!, scope, outbound);
      context.assertCurrent();
      checkSkill();
      if (JSON.stringify(directorBinding()) !== JSON.stringify(originalBinding)) throw new Error("导演模型或授权已变化，请重新核对。");
      if (JSON.stringify(deps.projects.openProject(input.projectId)) !== JSON.stringify(ws)) {
        throw new Error("作品内容已变化，请重新拆镜。");
      }
    };
    if (!shouldChunkByScene) {
      const fullPrompt = buildDirectorUserPrompt({
        episodeTitle: ep.title,
        scriptText: ep.scriptText,
        aspectRatio: ws.project.aspectRatio,
        knownCharacters,
        knownScenes,
        sceneRangeLabel: `${ep.title}（第 1–${paragraphs.length} 段）`,
        softTargetShotsPerScene: softTarget,
        activeSkillBlock: activeStoryboardSkill?.block ?? null,
      });
      const userPrompt = persistedSceneDrafts?.length === 1 ? sceneChunkRequest({
        projectId: input.projectId, episodeId: ep.id, ws, config: originalBinding, system: DIRECTOR_SYSTEM_PROMPT,
        draft: persistedSceneDrafts[0]!, markedParagraphs: splitNovelParagraphs(ep.scriptText, true), prompt: fullPrompt,
        facts: context.text,
      }).prompt : fullPrompt + context.text;
      const aiRes = await deps.runConfiguredTextModel({
        projectId: input.projectId,
        purpose: `导演拆镜：${ep.title}`,
        systemPrompt: DIRECTOR_SYSTEM_PROMPT,
        userPrompt,
        maxOutputTokens: 8192,
        scope, outbound, beforeDispatch: checkCurrent,
      });
      checkCurrent(false);
      if (!aiRes.ok) return { ok: false, message: aiRes.message };
      providerSummary = aiRes.providerSummary;
      const parsed = parseDirectorProposalJson(aiRes.rawText, providerSummary);
      requests.push({ range: ep.title, userPrompt, systemPrompt: DIRECTOR_SYSTEM_PROMPT,
        rawReply: aiRes.rawText, reused: false, template, ledgerId: aiRes.ledgerId });
      const parsedScenes = persistedSceneDrafts?.length === 1
        ? preserveChunkBoundary(parsed.scenes, persistedSceneDrafts[0]!, savedEpisodeScenes) : parsed.scenes;
      assertChunkSceneReferences(parsedScenes, ws, ep.id);
      for (const sc of parsedScenes) {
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
          activeSkillBlock: activeStoryboardSkill?.block ?? null,
        });
        activeChunks.push({ scDraft, rangeLabel, userPrompt });
      }

      const cache = new DirectorSceneCache(deps.projects, input.projectId, ep.id);
      const requestFor = (
        chunk: (typeof activeChunks)[number],
        preceding?: DirectorProposedScene,
      ) =>
        sceneChunkRequest({
          projectId: input.projectId,
          episodeId: ep.id,
          ws,
          config: input.facts ? { originalBinding, facts: input.facts } : originalBinding,
          system: DIRECTOR_SYSTEM_PROMPT,
          draft: chunk.scDraft,
          markedParagraphs,
          prompt: chunk.userPrompt,
          facts: context.text,
          preceding,
        });
      const { count: cachedPrefix, preceding } = reusableScenePrefix(
        activeChunks,
        cache,
        requestFor,
        (scenes) => assertChunkSceneReferences(scenes, ws, ep.id),
      );
      const headroom = checkMultiCallTextBudgetHeadroom(
        { projects: deps.projects, globalConfig: deps.globalConfig },
        {
          projectId: input.projectId,
          promptLengths: activeChunks.slice(cachedPrefix).map(
            (chunk, index) =>
              DIRECTOR_SYSTEM_PROMPT.length +
              requestFor(chunk, index === 0 ? preceding : undefined).prompt.length +
              (index === 0 ? 0 : 20000),
          ),
          purposeLabel: `逐场导演拆镜（${ep.title}）`,
          maxOutputTokens: 8192,
        },
      );
      if (!headroom.ok) return { ok: false, message: headroom.message };

      const sceneRunKey = `${input.projectId}:${ep.id}`;
      if (deps.activeSceneRuns.has(sceneRunKey)) {
        return { ok: false, message: "该分集正在逐场拆镜，请等待当前任务结束后再重试。" };
      }
      deps.activeSceneRuns.add(sceneRunKey);
      try {
        for (const chunk of activeChunks) {
          try {
            const { scDraft, rangeLabel } = chunk;
            const { prompt: actualPrompt, cacheKey } = requestFor(chunk, collectedScenes.at(-1));
            const cached = cache.get(cacheKey);
            checkCurrent(!cached);
            if (!cached) {
              cache.begin(cacheKey, rangeLabel, snap.routing.script?.modelId ?? "未知模型");
            }
            const aiRes = cached
              ? null
              : await deps.runConfiguredTextModel({
                  projectId: input.projectId,
                  purpose: `逐场拆镜：${rangeLabel}`,
                  systemPrompt: DIRECTOR_SYSTEM_PROMPT,
                  userPrompt: actualPrompt,
                  maxOutputTokens: 8192,
                  scope, outbound, beforeDispatch: checkCurrent,
                  onReserved: (ledgerId) => cache.attachLedger(cacheKey, ledgerId),
                }).catch((error: unknown) => {
                  // A rejected template check is a proven pre-send failure, including OAuth.
                  cache.finishIfUndispatched(cacheKey, error instanceof SkillSelectionChanged);
                  throw error;
                });
            if (aiRes && !aiRes.ok) {
              // The paid text service returns a negative result only before dispatch.
              // Network failures throw and retain the interruption guard.
              cache.finishIfUndispatched(cacheKey, true);
              return { ok: false, message: aiRes.message };
            }
            providerSummary = cached?.providerSummary ?? aiRes!.providerSummary;
            const parsed = cached ?? parseDirectorProposalJson(aiRes!.rawText, providerSummary);
            const rawReply = cached?.rawReply ?? aiRes?.rawText ?? "";
            const ledgerId = cached?.ledgerId ?? aiRes?.ledgerId;
            if (!cached) parsed.scenes = preserveChunkBoundary(parsed.scenes, scDraft, savedEpisodeScenes);
            assertChunkSceneReferences(parsed.scenes, ws, ep.id);
            if (!cached) {
              cache.put(cacheKey, {
                scenes: parsed.scenes,
                assets: parsed.assets,
                providerSummary, rawReply, ledgerId,
              });
            }
            checkCurrent(false);
            requests.push({ range: rangeLabel, userPrompt: actualPrompt, systemPrompt: DIRECTOR_SYSTEM_PROMPT,
              rawReply, reused: Boolean(cached), template, ledgerId });
            collectedScenes.push(
              ...mergeChunkScenes(parsed.scenes, scDraft, (sh) => ({
                ...sh,
                sourceSpan: alignShotSourceSpan(
                  sh,
                  paragraphs,
                  scDraft.paragraphStart,
                  scDraft.paragraphEnd,
                ),
              })),
            );
            collectedAssets.push(...parsed.assets);
          } catch (scErr) {
            if (scErr instanceof DirectorChangeKindError)
              return { ok: false, message: chunk.rangeLabel + " · " + scErr.message };
            const detail = scErr instanceof Error ? scErr.message : "返回格式异常";
            if (detail.includes("导演目录依据已变化")) return { ok: false, message: detail };
            return {
              ok: false,
              message: `逐场拆镜在 ${chunk.rangeLabel} 失败（${detail}）。建议在「长小说预分场」中将该场拆小后重试，不影响其他场次原文。`,
            };
          }
        }
      } finally {
        deps.activeSceneRuns.delete(sceneRunKey);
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
        inputRangeLabel: `${ep.title} · ${finalized.scenes.length} 场（共 ${paragraphs.length} 段）` +
          (activeStoryboardSkill ? ` · 模板 ${activeStoryboardSkill.id} v${activeStoryboardSkill.version} · ${activeStoryboardSkill.sha256}` : " · 已停用分镜模板"),
        outputSummary: `剪辑 ${allShots.length} 镜（需付费视频 ${paidCount} 镜 · 静帧推拉 ${allShots.length - paidCount} 镜 · 软目标 ${softTarget} 镜/场）`,
        warnings: finalized.grounding?.warnings ?? [],
        executedAt: new Date().toISOString(),
      },
    };
    const reviewReport = reviewProposalAgainstScript({
      proposal: withTraces,
      scriptText: ep.scriptText,
      contentMode: ep.contentMode,
      existingAssets: ws.assets,
      episodeTitle: ep.title,
    });
    const proposal = stampDirectorProposalSnapshot(ws, ep.id, {
      ...withTraces,
      reviewReport,
    });
    context.assertCurrent();
    recordDirectorEvidence(proposal, requests, input.facts && { selection: input.facts, text: context.text });
    saveDirectorProposalBaseline(deps.projects, ws, proposal);
    if (shouldChunkByScene) new DirectorSceneCache(deps.projects, input.projectId, ep.id).clear();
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
