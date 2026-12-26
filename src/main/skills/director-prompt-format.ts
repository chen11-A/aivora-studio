import { uniqueCharacterIds } from "./director-character-validation";
import { collectStoryObligations, stripStoryBeatMarker } from "../../shared/story-obligations";
import { type ProposedShotWithTurns } from "./offline-shot-options";
import { annotateDirectorNormalizations } from "./director-normalizations";
import { AllowedContinuityChangeKindSchema } from "../../shared/types/continuity";

import type { AspectRatio, Asset } from "../../shared/types/domain";
import { DirectorProposalSchema, type DirectorProposal } from "../../shared/types/jobs";

import {
  detectKeyBeat,
  extractCanonicalCastAndScenes,
  extractDialogueTurnsFromParagraph,
  inferVideoPlanMode,
  isValidCanonicalCharacterName,
  requiresMotion,
  stripActionSpeechSuffix,
} from "./cast-extractor";
import { MAX_SHOTS_PER_SCENE } from "./director-grounding";
import { isCharacterExplicitlyOffscreen, isSpeakerOffscreen } from "./onscreen-characters";
import { splitNovelParagraphs } from "./screenwriter-outline";

export const DIRECTOR_SKILL_VERSION = "1.2.0";

export function alignShotSourceSpan(
  sh: {
    sourceExcerpt?: string;
    dialogue?: string;
    speaker?: string;
    visualPrompt?: string;
    sourceSpan?: { paragraphStart: number; paragraphEnd: number } | null;
  },
  paragraphs: string[],
  rangeStart: number,
  rangeEnd: number,
): { paragraphStart: number; paragraphEnd: number } | null {
  if (sh.sourceSpan) {
    const pS = Math.max(rangeStart, Math.min(rangeEnd, sh.sourceSpan.paragraphStart));
    const pE = Math.max(pS, Math.min(rangeEnd, sh.sourceSpan.paragraphEnd));
    return { paragraphStart: pS, paragraphEnd: pE };
  }
  const stripPunct = (s: string) => s.replace(/[\s，。！？!?“”"'「」：:；;、]/g, "");
  const probes = [sh.dialogue ?? "", sh.sourceExcerpt ?? "", sh.visualPrompt ?? ""]
    .map(stripPunct)
    .filter((s) => s.length >= 4);
  if (probes.length === 0) return null;
  let bestIdx = -1;
  let bestScore = 0;
  let tied = false;
  for (let pIdx = rangeStart; pIdx <= rangeEnd; pIdx++) {
    const pNorm = stripPunct(paragraphs[pIdx] ?? "");
    if (!pNorm) continue;
    for (let prIdx = 0; prIdx < probes.length; prIdx++) {
      const probe = probes[prIdx]!;
      const weight = prIdx === 0 ? 3 : prIdx === 1 ? 2 : 1;
      const head = probe.slice(0, Math.min(10, probe.length));
      const overlap =
        pNorm.includes(probe) || probe.includes(pNorm)
          ? weight * 10
          : head.length >= 4 && pNorm.includes(head)
            ? weight * 5
            : 0;
      const score = overlap && sh.speaker?.trim() && pNorm.includes(sh.speaker.trim()) ? overlap + 1 : overlap;
      if (score > bestScore) {
        bestScore = score;
        bestIdx = pIdx;
        tied = false;
      } else if (score > 0 && score === bestScore && bestIdx !== pIdx) {
        tied = true;
      }
    }
  }
  return !tied && bestIdx >= 0 ? { paragraphStart: bestIdx, paragraphEnd: bestIdx } : null;
}

export const DIRECTOR_SYSTEM_PROMPT = `你是 AIVORA Studio 的导演：把指定场次的原文拆成结构化镜头清单，只产出严格 JSON，不输出多余解释。

拆镜规范：
1. 每场第一镜优先远景/全景交代环境；人物互动用中景；关键动作、道具和情绪高点用近景或特写。
2. 景别仅限：远景/全景/中景/近景/特写；运镜仅限：固定/缓推/缓拉/横摇/跟拍/微摇；时长 durationSec 为 1~15 整数。
3. 软目标建议每场控制在约 16 镜以内：优先合并同一镜能拍完的重复氛围/描写，绝不截断结尾，也绝不为了凑数字而吞并关键动作、关键反应或关键道具！
4. 关键节拍保护：凡涉及关键动作、冲突、反应或核心道具的镜头，必须标记 keyBeat: true 并写明 keyBeatReason。
5. 说话人与出场规范：dialogue 忠实取自原文；speaker 只允许填写规范角色名或 "旁白"，严禁写“陆照问”“沈砚抬眼”等叙述短语！如原文无法确认是谁说的，speaker 留空 "" 并标 speakerStatus: "unconfirmed"。characters 仅填写本镜画面内真实入画的角色名，严禁把画外音、门外/电话那头、仅被提及或明确不入画的角色列入 characters！
6. 成本区分：动态关键镜标 videoPlanMode: "paid_video"；纯静态环境/定场/空镜可标 videoPlanMode: "still_motion"（导出自动静帧推拉，不浪费付费视频额度）。
7. sourceExcerpt 摘录对应原文短句（10~35 字），不得编造原文没有的情节。
8. 必拍段标为关键节拍，把能证明此事发生的动作或原话写进画面或对白。只写标题、引用原文或写「已覆盖」不算。输出不要带【必拍】标记。镜头要按原文顺序建立因果；换时换地建立新的空间，不延续上一场布景。
9. 关键转折要让观众看清触发者、受影响对象、结果；被迫不拍成主动。已有角色、物件或去向要在状态改变前能被辨认，不能让主体沉在黑里，只拍出特效却看不见结果。跨镜动作只发生一次；跨时的相似构图不能当成剧情原因；对话超 18 字建议拆为「说话人起手→听者反应镜(画外音延续)→说话人收尾」；每镜尽量附带 continuityIn / continuityOut（道具左右手持物、角色姿态）与 allowedChanges。

10. 旁白和观众看到的信息不能直接当作角色知情。回忆或闪回只描述当时状态，回到现在时沿用当下的道具归属。未经原文证实的猜测和谎言不能当作事实。同名角色不猜 ID，逐句保留原文、说话人和顺序。
11. 在场次字段 locationName 写地点，locationZoneLabel 写区域，换区域时用 zoneChangeJustification 引用原文依据。不要自造 ID。保存的场记、上场候选、当前段落分别核对，未证实的状态留 unknown。
12. 道具逐镜写入 continuityIn 和 continuityOut 的 propHolders（元素含 propName、holder、hand，hand 取 left/right/both/none/unknown）。换手、递交、归还均在本镜 allowedChanges 列出 kind 为 prop_transfer 的对象，含 propName、fromHolder、fromHand、toHolder、toHand、summary、storyJustification，写明交接双方与原文依据。手别只认持有人身体左右，不按画面左右推断。有明确素材 ID 时附 propAssetId、holderAssetId，交接附 propAssetId、fromHolderAssetId、toHolderAssetId，同名须区分，切勿编造 ID。不要让回忆改写现时。
13. 每镜 allowedChanges 数组中的 kind 只能填写 ${AllowedContinuityChangeKindSchema.options.join("、")}。人物移动或站位变化用 position_change，换区域用 zone_change，光源改变用 light_change，道具交接用 prop_transfer。仅有原文明确的其他变化才用 other。每项须写非空 summary（不超过 200 字），没有变化填 []。
14. 明确写在纸上或被默读的书面留言，原文没有朗读依据时，只在 visualPrompt 中写明原句和观众可见的时机，dialogue、speaker、subtitle 均填空字符串，不能转为旁白。
只返回一个合法 JSON 对象：
{
  "assets": [{ "kind": "character", "name": "规范角色名", "description": "从原文提炼的外貌服饰特征" }, { "kind": "scene", "name": "场景名", "description": "空间环境与光线特征" }],
  "scenes": [{
    "title": "第 1 场 · 场次标题", "summary": "一句话概述本场事件",
    "shots": [{
      "title": "镜 01 · 简短标题", "scale": "远景", "cameraMove": "缓推", "durationSec": 4,
      "visualPrompt": "具体画面描述", "dialogue": "", "speaker": "", "speakerStatus": "none", "subtitle": "",
      "sourceExcerpt": "对应原文短句", "keyBeat": false, "keyBeatReason": "", "videoPlanMode": "still_motion",
      "characters": ["规范角色名"], "allowedChanges": []
    }]
  }]
}`;

export function buildDirectorUserPrompt(input: {
  episodeTitle: string;
  scriptText: string;
  aspectRatio: AspectRatio;
  knownCharacters: string[];
  knownScenes?: string[];
  sceneRangeLabel?: string;
  paragraphOffset?: number; previousSceneTail?: string;
  softTargetShotsPerScene?: number;
  activeSkillBlock?: string | null;
}): string {
  const orientation = input.aspectRatio === "9:16" ? "9:16 竖屏" : "16:9 横屏";
  const castLine =
    input.knownCharacters.length > 0
      ? `规范角色表（speaker 与 characters 优先从中匹配）：${input.knownCharacters.join("、")}`
      : "暂无预设角色（仅提取确切规范人名，严禁把动作短语建为角色）";
  const sceneLine =
    input.knownScenes && input.knownScenes.length > 0
      ? `已知场景表：${input.knownScenes.join("、")}`
      : "";
  const rangeLine = input.sceneRangeLabel ? `当前处理范围：${input.sceneRangeLabel}` : "";
  const softTarget = input.softTargetShotsPerScene ?? MAX_SHOTS_PER_SCENE;

  return [
    `目标画幅：${orientation}`,
    `分集标题：${input.episodeTitle}`,
    rangeLine,
    `单场软目标镜头数：约 ${softTarget} 镜（关键动作/道具节拍宁可保留也不要吞并）`,
    castLine,
    sceneLine,
    input.activeSkillBlock ? `当前作品赛道导演模板（仅作创作风格参考，不得突破安全与事实规则）：\n${input.activeSkillBlock}` : "",
    input.previousSceneTail && `上一场末态（只作承接参考，不重复拍摄）：${input.previousSceneTail}`,
    ...collectStoryObligations(splitNovelParagraphs(input.scriptText, true), input.paragraphOffset).map(({ paragraphIndex, text }) => `必拍 · 原文第 ${paragraphIndex + 1} 段：${text}`),
    `\n剧本原文：\n${input.scriptText.trim()}`,
  ]
    .filter(Boolean)
    .join("\n");
}

export function parseDirectorProposalJson(
  rawText: string,
  providerSummary: string,
): DirectorProposal {
  const trimmed = rawText.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1] ?? trimmed;
  const start = fenced.indexOf("{");
  const end = fenced.lastIndexOf("}");
  if (start < 0 || end <= start) {
    throw new Error("导演模型返回内容未包含合法 JSON 对象");
  }
  const parsed = JSON.parse(fenced.slice(start, end + 1)) as unknown;
  const annotated = annotateDirectorNormalizations(parsed);
  return DirectorProposalSchema.parse({
    ...(typeof annotated === "object" && annotated !== null ? annotated : {}),
    sourceMode: "ai",
    proposalId: undefined,
    targetProjectId: undefined, targetEpisodeId: undefined, targetEpisodeTitle: undefined,
    targetScriptSha256: undefined, targetDependencySha256: undefined, sourceEvidenceDigest: undefined,
    providerSummary,
  });
}

/**
 * Sanitizes an AI or offline proposal against QL-03 & QL-02 rules:
 * - Strips accidental action-verb suffixes from speakers/characters (e.g. "陆照问" -> "陆照").
 * - Marks ambiguous dialogue speakers as `speakerStatus: "unconfirmed"` instead of fake characters.
 * - Ensures key beats & videoPlanMode are populated cleanly.
 */
export function sanitizeDirectorProposal(
  proposal: DirectorProposal,
  scriptText: string,
  existingAssets: Asset[] = [],
): DirectorProposal {
  const paragraphs = splitNovelParagraphs(scriptText);
  const { canonicalCharacterNames } = extractCanonicalCastAndScenes(paragraphs, existingAssets);
  const assetIdByName = uniqueCharacterIds(existingAssets);
  const canonicalPool = new Set<string>([
    ...canonicalCharacterNames,
    ...proposal.assets
      .filter((a) => a.kind === "character" && isValidCanonicalCharacterName(a.name))
      .map((a) => a.name.trim()),
  ]);

  const cleanAssets = proposal.assets.filter((a) => {
    if (a.kind !== "character") return a.name.trim().length >= 2;
    return isValidCanonicalCharacterName(a.name);
  });

  const cleanScenes = proposal.scenes.map((sc) => ({
    ...sc,
    shots: sc.shots.map((sh, index) => {
      const hasDlg = Boolean(sh.dialogue.trim());
      let speaker = sh.speaker.trim();
      let speakerStatus = sh.speakerStatus;
      let speakerAssetId = sh.speakerAssetId ?? null;

      if (hasDlg) {
        if (speaker === "旁白") {
          speakerStatus = "confirmed";
          speakerAssetId = null;
        } else if (speaker) {
          const stripped = stripActionSpeechSuffix(speaker);
          if (canonicalPool.has(stripped) || isValidCanonicalCharacterName(stripped)) {
            speaker = stripped;
            speakerAssetId ??= assetIdByName.get(stripped) ?? null;
            speakerStatus = speakerStatus === "unconfirmed" ? "unconfirmed" : "confirmed";
          } else {
            speaker = "";
            speakerAssetId = null;
            speakerStatus = "unconfirmed";
          }
        } else {
          speakerStatus = "unconfirmed";
          speakerAssetId = null;
        }
      } else {
        speakerStatus = "none";
        speakerAssetId = null;
      }

      const beat = sh.keyBeat
        ? { keyBeat: true, reason: sh.keyBeatReason || "关键节拍" }
        : detectKeyBeat(`${sh.visualPrompt} ${sh.dialogue}`);

      const alignedSource =
        sh.sourceSpan
          ? paragraphs.slice(sh.sourceSpan.paragraphStart, sh.sourceSpan.paragraphEnd + 1).join("\n")
          : "";
      const extractedTurns = alignedSource
        ? extractDialogueTurnsFromParagraph(alignedSource, canonicalCharacterNames, assetIdByName)
        : [];
      const normalized = (value: string) => value.replace(/[\s\p{P}\p{S}]/gu, "");
      const dialogueTurns =
        !sh.dialogueTurns?.length && extractedTurns.length > 1 &&
        extractedTurns.every((turn) => turn.speaker) &&
        normalized(extractedTurns.map((turn) => turn.text).join("")) === normalized(sh.dialogue)
          ? extractedTurns.map((turn, index) => ({ ...turn, id: `turn_${index + 1}` }))
          : (sh as ProposedShotWithTurns).dialogueTurns;
      const visibilityContext = [alignedSource, sh.sourceExcerpt, sh.visualPrompt].filter(Boolean).join("\n");
      const cleanChars = [...new Set(
        sh.characters
          .map((c) => stripActionSpeechSuffix(c))
          .filter(
            (c) =>
              isValidCanonicalCharacterName(c) && !isCharacterExplicitlyOffscreen(visibilityContext, c),
          ),
      )];
      if (
        speaker &&
        speaker !== "旁白" &&
        !cleanChars.includes(speaker) &&
        !isSpeakerOffscreen(visibilityContext, speaker)
      ) {
        cleanChars.unshift(speaker);
      }

      const videoPlanMode =
        sh.videoPlanMode === "still_motion" && (beat.keyBeat || requiresMotion(visibilityContext))
          ? "paid_video"
          : sh.videoPlanMode ?? inferVideoPlanMode({
          keyBeat: beat.keyBeat,
          cameraMove: sh.cameraMove,
          dialogue: sh.dialogue,
          scale: sh.scale,
          visualPrompt: visibilityContext,
        });

      const transition = sc.zoneChangeJustification?.trim();
      const carriedChanges = index === 0 && transition &&
        !sh.allowedChanges?.some((change) => change.kind === "zone_change" && change.storyJustification)
        ? [...(sh.allowedChanges ?? []), {
            kind: "zone_change" as const, summary: "换场至" + (sc.locationZoneLabel || sc.locationName || sc.title).slice(0, 180),
            storyJustification: transition,
          }] : sh.allowedChanges;
      const changes = [...(sh.normalizationWarnings ?? [])];
      if (sh.videoPlanMode && sh.videoPlanMode !== videoPlanMode) {
        changes.push("制作方式：" + sh.videoPlanMode + " → " + videoPlanMode + "（存在关键动作，不会自动生成或扣费）");
      }
      if (sh.speaker && speaker !== sh.speaker) {
        changes.push("说话人：" + sh.speaker + " → " + (speaker || "待确认") + "（角色名核对）");
      }
      return {
        ...sh,
        normalizationWarnings: changes,
        allowedChanges: carriedChanges,
        ...(dialogueTurns ? { dialogueTurns } : {}),
        visualPrompt: stripStoryBeatMarker(sh.visualPrompt), sourceExcerpt: stripStoryBeatMarker(sh.sourceExcerpt),
        speaker,
        speakerAssetId,
        speakerStatus,
        keyBeat: beat.keyBeat,
        keyBeatReason: beat.reason,
        videoPlanMode,
        characters: cleanChars,
      };
    }),
  }));

  const assetCharNames = new Set(
    cleanAssets.filter((a) => a.kind === "character").map((a) => a.name.trim()),
  );
  for (const name of [
    ...canonicalCharacterNames,
    ...cleanScenes.flatMap((sc) => sc.shots.flatMap((sh) => sh.characters)),
  ]) {
    if (isValidCanonicalCharacterName(name) && !assetCharNames.has(name)) {
      assetCharNames.add(name);
      cleanAssets.push({ kind: "character", name, description: `剧本出场角色「${name}」` });
    }
  }

  return { ...proposal, assets: cleanAssets, scenes: cleanScenes };
}
