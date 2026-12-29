import { sameProp, sameHolder } from "./prop-identity";
import { isKnownValue, resolveShotEffectiveZone } from "./continuity-validator";
import { resolveShotTrimWindow } from "./media-selection";
import type { ContinuityHand, LightState } from "./types/continuity";
import type { ProjectWorkspace, Shot } from "./types/domain";
import type { SeamContinuityAudit } from "./seam-continuity-audit";
import type {
  SeamGroundedReferenceSummary,
  SeamHandoffCompatibility,
  SeamHandoffTarget,
  SeamRepairPlacement,
  SeamRepairStrategy,
  SeamTimelineImpact,
} from "./types/seam-continuation";

function handLabelZh(hand?: ContinuityHand): string {
  if (hand === "left") return "左手";
  if (hand === "right") return "右手";
  if (hand === "both") return "双手";
  return "";
}

function lightRuleZh(fixture: string, state: LightState): string {
  if (state === "unlit") return `${fixture}保持熄灭、不亮起`;
  if (state === "lit") return `${fixture}保持点亮`;
  if (state === "dim") return `${fixture}保持微暗低亮`;
  if (state === "natural") return `${fixture}仅自然光`;
  return "";
}

export function recommendSeamStrategy(input: {
  workspace: ProjectWorkspace;
  prevShot: Shot;
  nextShot: Shot;
  audit: SeamContinuityAudit;
  sparePrevTailSec: number;
  spareNextHeadSec: number;
  prevAlternateTakeCount: number;
  nextAlternateTakeCount: number;
}): {
  canFixWithoutGeneration: boolean;
  noGenReasons: string[];
  recommendedStrategy: SeamRepairStrategy;
  recommendedPlacement: SeamRepairPlacement;
  recommendedHandoffTarget: SeamHandoffTarget;
  strategyReasons: string[];
  hasPropHolderTransition: boolean;
  defaultActionBeat: string;
} {
  const { prevShot, nextShot, audit, sparePrevTailSec, spareNextHeadSec, prevAlternateTakeCount, nextAlternateTakeCount } =
    input;
  const noGenReasons: string[] = [];
  if (sparePrevTailSec >= 0.5) {
    noGenReasons.push(`前镜实际采用出点后尚有 ${sparePrevTailSec.toFixed(1)}s 未用完的源视频余量，可先拉长出点微调`);
  }
  if (spareNextHeadSec >= 0.5) {
    noGenReasons.push(`后镜实际采用入点前尚有 ${spareNextHeadSec.toFixed(1)}s 源视频余量，可前移入点衔接`);
  }
  if (prevAlternateTakeCount > 0) {
    noGenReasons.push(`前镜另有 ${prevAlternateTakeCount} 个已生成的备选视频版本可直接对比切换`);
  }
  if (nextAlternateTakeCount > 0) {
    noGenReasons.push(`后镜另有 ${nextAlternateTakeCount} 个已生成的备选视频版本可直接对比切换`);
  }
  const canFixWithoutGeneration = noGenReasons.length > 0;

  const prevOut = prevShot.performanceSheet?.continuityOut ?? prevShot.performanceSheet?.continuityIn;
  const nextIn = nextShot.performanceSheet?.continuityIn;
  let propTransferSummary = "";
  let hasPropHolderTransition = false;

  for (const np of nextIn?.propHolders ?? []) {
    const pp = prevOut?.propHolders?.find((p) => sameProp(p, np));
    if (pp && isKnownValue(pp.holder) && isKnownValue(np.holder) && !sameHolder(pp, np)) {
      hasPropHolderTransition = true;
      const fromH = handLabelZh(pp.hand);
      const toH = handLabelZh(np.hand);
      propTransferSummary = `${pp.holder}${fromH ? fromH : ""}将${np.propName}递出，${np.holder}${toH ? toH : ""}接稳${np.propName}`;
      break;
    }
  }

  const prevZone = resolveShotEffectiveZone(input.workspace, prevShot, "out");
  const nextZone = resolveShotEffectiveZone(input.workspace, nextShot, "in");
  const crossZoneJump = Boolean(
    !audit.sameZone &&
      prevZone.zoneLabel &&
      nextZone.zoneLabel &&
      prevZone.zoneLabel !== nextZone.zoneLabel,
  );
  const angleOrScaleCut =
    !audit.sameZone ||
    prevShot.scale !== nextShot.scale ||
    prevShot.cameraMove !== nextShot.cameraMove;

  const reasons: string[] = [];
  let recommendedStrategy: SeamRepairStrategy;
  let recommendedPlacement: SeamRepairPlacement = "replace_next";
  let recommendedHandoffTarget: SeamHandoffTarget = "flow_ingredients";

  if (hasPropHolderTransition || audit.planConflictCheck.status === "conflict") {
    recommendedStrategy = "insert_bridge";
    recommendedPlacement = "insert_between";
    recommendedHandoffTarget = "flow_ingredients";
    if (propTransferSummary) {
      reasons.push(`检测到关键交接动作缺口（${propTransferSummary}），适合在两镜间插入一段完整过渡镜头，不重拍其余分镜`);
    } else {
      reasons.push(`场记开收镜计划存在过渡冲突（${audit.planConflictCheck.detail}），推荐补拍一段过渡镜桥接`);
    }
    if (crossZoneJump) {
      reasons.push(`上一镜「${prevZone.zoneLabel}」与下一镜「${nextZone.zoneLabel}」存在空间切换，将过滤旧空间参考以防跳回`);
    }
  } else if (canFixWithoutGeneration && !crossZoneJump && !angleOrScaleCut) {
    recommendedStrategy = "trim_only";
    recommendedPlacement = "replace_next";
    recommendedHandoffTarget = "flow_frames";
    reasons.push("已有源素材余量或备选版本可先尝试剪接修复，无需立即消耗生成额度");
  } else if (angleOrScaleCut) {
    recommendedStrategy = "new_angle";
    recommendedPlacement = "replace_next";
    recommendedHandoffTarget = "flow_ingredients";
    reasons.push(
      !audit.sameZone
        ? "前后镜跨越不同空间区域，推荐按新机位+多参考图重拍后镜（不锁定上镜尾帧以免退回旧场景）"
        : `景别由「${prevShot.scale}」切往「${nextShot.scale}」反打/反应镜，推荐多参考重拍以保人物站位、方向与道具一致`,
    );
  } else {
    recommendedStrategy = "extend_tail";
    recommendedPlacement = "replace_next";
    recommendedHandoffTarget = "flow_frames";
    reasons.push("前后镜同属一区且机位连续，推荐使用上一镜真实采用尾段/出点帧顺延续拍或首尾帧桥接");
  }

  const changeAction = (nextShot.performanceSheet?.allowedChanges ?? [])
    .map((c) => c.summary.trim())
    .filter(Boolean)
    .join("；");
  const defaultActionBeat =
    propTransferSummary ||
    changeAction ||
    nextShot.visualPrompt.trim() ||
    `衔接「${prevShot.title}」动作继续演进至「${nextShot.title}」`;

  return {
    canFixWithoutGeneration,
    noGenReasons,
    recommendedStrategy,
    recommendedPlacement,
    recommendedHandoffTarget,
    strategyReasons: reasons,
    hasPropHolderTransition,
    defaultActionBeat,
  };
}

export function resolveSeamHandoffCompatibility(input: {
  strategy: SeamRepairStrategy;
  handoffTarget: SeamHandoffTarget;
  sameZone: boolean;
  excludedPrevFromNext: boolean;
  hasPrevVideo: boolean;
  hasNextVideo: boolean;
  hasGroundedRefs: boolean;
  missingSceneLabel?: string;
  protocol: string;
  modelId: string;
  durationSec: number;
}): SeamHandoffCompatibility {
  const {
    strategy,
    handoffTarget,
    excludedPrevFromNext,
    hasPrevVideo,
    hasNextVideo,
    hasGroundedRefs,
    protocol,
    modelId,
    durationSec,
  } = input;
  const warnings: string[] = [];

  if (handoffTarget === "flow_extend") {
    if (strategy === "new_angle" || strategy === "insert_bridge" || excludedPrevFromNext) {
      warnings.push("Flow Extend 会延续上一镜画面机位；跨景别或防回旧区场景建议改选 Flow Ingredients（多参考图）。");
    }
    return {
      handoffTarget,
      effectiveVideoGenMode: "first_frame",
      includeTailClip: true,
      includePrevTailFrame: false,
      includeNextHeadFrame: false,
      includeLockedRefs: false,
      warnings,
      blockingReason: hasPrevVideo ? null : "前镜尚无已采用的视频版本，无法裁剪真实尾段供 Flow Extend 续拍。",
    };
  }

  if (handoffTarget === "flow_frames") {
    if (excludedPrevFromNext) {
      warnings.push("上一镜位于已排除空间区域，首帧锚定上镜尾帧可能带出旧场景背景，建议改选 Flow Ingredients。");
    }
    const useLastFrame = hasNextVideo && strategy === "extend_tail" && !excludedPrevFromNext;
    return {
      handoffTarget,
      effectiveVideoGenMode: useLastFrame ? "first_last" : "first_frame",
      includeTailClip: false,
      includePrevTailFrame: true,
      includeNextHeadFrame: useLastFrame,
      includeLockedRefs: false,
      warnings,
      blockingReason: hasPrevVideo ? null : "前镜尚无已采用的视频版本，无法抽取实际采用出点帧作为 Flow 首帧。",
    };
  }

  if (handoffTarget === "flow_ingredients") {
    if (strategy === "extend_tail" && hasPrevVideo) {
      warnings.push("同机位动作延续若想完全咬合前镜结尾姿态，也可对比 Flow Frames 或 Extend。");
    }
    return {
      handoffTarget,
      effectiveVideoGenMode: "multimodal_ref",
      includeTailClip: false,
      includePrevTailFrame: false,
      includeNextHeadFrame: false,
      includeLockedRefs: true,
      warnings,
      blockingReason: input.missingSceneLabel
        ? `缺少「${input.missingSceneLabel}」的已锁定场景图。请先在角色场景页补图并锁定，再打包给 Flow。`
        : hasGroundedRefs
        ? null
        : "当前镜头缺少已锁定的目标空间/角色/道具参考图，无法打包 Flow Ingredients。",
    };
  }

  // API path preflight & mutual-exclusion guard
  if (!protocol || protocol === "none" || !modelId) {
    return {
      handoffTarget: "api",
      effectiveVideoGenMode: "first_frame",
      includeTailClip: false,
      includePrevTailFrame: false,
      includeNextHeadFrame: false,
      includeLockedRefs: false,
      warnings,
      blockingReason: "尚未在「模型中心」配置默认生成视频模型，无法由 AIVORA 直接提交 API。",
    };
  }

  const m = modelId.toLowerCase();
  const isSeedance = protocol === "seedance-video" || m.includes("seedance");
  const isGemini = protocol === "gemini-official";

  const missingSceneBlock = input.missingSceneLabel
    ? `缺少「${input.missingSceneLabel}」的已锁定场景图。请先在角色场景页补图并锁定后再提交。`
    : null;

  if (isSeedance) {
    if (strategy === "extend_tail" && !excludedPrevFromNext && hasPrevVideo) {
      if (hasNextVideo) {
        warnings.push("即梦 Seedance 首尾帧（first_frame/last_frame）与多模态参考图官方互斥，已自动切换为纯首尾帧桥接以防参数冲突。");
        return {
          handoffTarget: "api", effectiveVideoGenMode: "first_last",
          includeTailClip: false, includePrevTailFrame: true, includeNextHeadFrame: true, includeLockedRefs: false,
          warnings, blockingReason: null,
        };
      }
      return {
        handoffTarget: "api", effectiveVideoGenMode: "multimodal_ref",
        includeTailClip: true, includePrevTailFrame: false, includeNextHeadFrame: false, includeLockedRefs: hasGroundedRefs,
        warnings, blockingReason: null,
      };
    }
    return {
      handoffTarget: "api", effectiveVideoGenMode: "multimodal_ref",
      includeTailClip: false, includePrevTailFrame: false, includeNextHeadFrame: false, includeLockedRefs: hasGroundedRefs,
      warnings,
      blockingReason: missingSceneBlock ?? (hasGroundedRefs ? null : "缺少已锁定的角色/场景/道具参考图，Seedance 多参考模式无法发车。"),
    };
  }

  if (isGemini) {
    if (strategy === "extend_tail" && !excludedPrevFromNext && hasPrevVideo) {
      if (hasNextVideo && durationSec > 10) {
        warnings.push("Gemini Omni 首尾帧模式官方时长上限为 10 秒，建议保留 3–10 秒区间。");
      }
      return {
        handoffTarget: "api", effectiveVideoGenMode: hasNextVideo ? "first_last" : "first_frame",
        includeTailClip: false, includePrevTailFrame: true, includeNextHeadFrame: hasNextVideo, includeLockedRefs: false,
        warnings, blockingReason: null,
      };
    }
    return {
      handoffTarget: "api", effectiveVideoGenMode: "multimodal_ref",
      includeTailClip: false, includePrevTailFrame: false, includeNextHeadFrame: false, includeLockedRefs: hasGroundedRefs,
      warnings,
      blockingReason: missingSceneBlock ?? (hasGroundedRefs ? null : "缺少已锁定的目标场景或角色参考图，Gemini 多参考模式无法提交。"),
    };
  }

  // Kling / OpenAI-compat / other single-or-pair-frame video APIs
  if ((strategy === "new_angle" || strategy === "insert_bridge") && hasGroundedRefs) {
    return {
      handoffTarget: "api",
      effectiveVideoGenMode: "first_frame",
      includeTailClip: false,
      includePrevTailFrame: false,
      includeNextHeadFrame: false,
      includeLockedRefs: false,
      warnings,
      blockingReason: `当前模型「${modelId}」（协议 ${protocol}）不支持多参考图+主体一致（multimodal_ref），无法同时锁住目标场景与角色/道具；请切换至即梦 Seedance、Google Gemini 或改用 Google Flow 网页打包。`,
    };
  }

  return {
    handoffTarget: "api",
    effectiveVideoGenMode: hasPrevVideo && hasNextVideo && !excludedPrevFromNext ? "first_last" : "first_frame",
    includeTailClip: false,
    includePrevTailFrame: hasPrevVideo && !excludedPrevFromNext,
    includeNextHeadFrame: hasPrevVideo && hasNextVideo && !excludedPrevFromNext,
    includeLockedRefs: false,
    warnings,
    blockingReason: hasPrevVideo ? null : "前镜尚未采用成品视频，无法抽取首帧提交单帧视频接口。",
  };
}

export function compileSeamContinuationPrompt(input: {
  workspace: ProjectWorkspace;
  prevShot: Shot;
  nextShot: Shot;
  strategy: SeamRepairStrategy;
  actionBeat: string;
  targetZoneLabel: string;
  excludedZoneLabels: string[];
  groundedRefs: SeamGroundedReferenceSummary[];
}): string {
  const { workspace, prevShot, nextShot, strategy, actionBeat, targetZoneLabel, excludedZoneLabels, groundedRefs } = input;
  const lines: string[] = [];
  if (workspace.project.stylePreset) {
    lines.push(`画面质感：${workspace.project.stylePreset}，画幅 ${workspace.project.aspectRatio}。`);
  }

  const exclClause = excludedZoneLabels.length > 0 ? `，严格不回${excludedZoneLabels.join("、")}` : "";
  if (targetZoneLabel) {
    lines.push(`空间与场景锁定：${targetZoneLabel}${exclClause}。`);
  } else if (excludedZoneLabels.length > 0) {
    lines.push(`空间排除：严格不回${excludedZoneLabels.join("、")}。`);
  }

  const nextIn = nextShot.performanceSheet?.continuityIn;
  const prevOut = prevShot.performanceSheet?.continuityOut ?? prevShot.performanceSheet?.continuityIn;
  const lightRules: string[] = [];
  const seenFixtures = new Set<string>();
  for (const light of [...(nextIn?.lights ?? []), ...(prevOut?.lights ?? [])]) {
    if (light.state === "unknown" || seenFixtures.has(light.fixture)) continue;
    seenFixtures.add(light.fixture);
    const rule = lightRuleZh(light.fixture, light.state);
    if (rule) lightRules.push(rule);
  }
  if (lightRules.length > 0) {
    lines.push(`灯光连戏：${lightRules.join("；")}。`);
  }

  const propRules: string[] = [];
  for (const np of nextIn?.propHolders ?? []) {
    const pp = prevOut?.propHolders?.find((p) => sameProp(p, np));
    if (pp && isKnownValue(pp.holder) && isKnownValue(np.holder) && !sameHolder(pp, np)) {
      propRules.push(
        `${np.propName}由${pp.holder}${handLabelZh(pp.hand)}递出，${np.holder}${handLabelZh(np.hand)}接稳，不漏交接细节`,
      );
    } else if (isKnownValue(np.holder)) {
      propRules.push(`${np.propName}保持由${np.holder}${handLabelZh(np.hand)}稳持`);
    }
  }
  if (propRules.length > 0) {
    lines.push(`道具与手部连戏：${propRules.join("；")}。`);
  }

  const blocking = (nextIn?.characters ?? [])
    .filter((c) => isKnownValue(c.position))
    .map((c) => `${c.characterName}（${c.position}${isKnownValue(c.facing) ? `，朝向${c.facing}` : ""}）`);
  if (blocking.length > 0) {
    lines.push(`站位与方向：${blocking.join("、")}。`);
  }

  const beat = actionBeat.trim() || nextShot.visualPrompt.trim() || nextShot.title;
  lines.push(`核心动作表演：${beat}。`);

  if (strategy === "extend_tail") {
    lines.push("镜头接续：严格承接上一镜采用结尾的机位透视、人物姿态与光线节奏自然延续，无跳帧突兀转折。");
  } else if (strategy === "insert_bridge") {
    lines.push("补拍桥接：在单一动态镜头内清晰完成起势、递交与收势，动作落地瞬间方便硬切接回后续反应镜。");
  } else if (strategy === "new_angle") {
    lines.push("反打新机位：保持人物服装外貌、朝向视线与道具左右手一致性，按新景别自然衔接上一镜末尾动作。");
  }

  if (groundedRefs.length > 0) {
    lines.push(`仅使用锁定参考资产：${groundedRefs.map((r) => r.name).join("、")}。`);
  }
  return lines.join("\n");
}

export function detectPromptContradictions(input: {
  prompt: string;
  excludedZoneLabels: string[];
  prevShot: Shot;
  nextShot: Shot;
}): string[] {
  const issues: string[] = [];
  const text = input.prompt;
  const negClauseRe = /(不回|严禁|切勿|不得|不要|避免|禁止|离开|走出|远离|排除|绝不|并非|不是)(?:[^，。；;\n]*(?:、|或|及|与))?[^，。；;\n]{0,3}$/;

  for (const rawEx of input.excludedZoneLabels) {
    const ex = rawEx.trim();
    if (!ex) continue;
    let idx = text.indexOf(ex);
    while (idx !== -1) {
      const lineStart = Math.max(0, text.lastIndexOf("\n", idx) + 1, idx - 24);
      const before = text.slice(lineStart, idx).replace(/[\s：「」]/g, "");
      if (!negClauseRe.test(before)) {
        issues.push(`提示词正文提及已排除区域「${ex}」但缺少明确排除前缀（例如“不回${ex}”）`);
        break;
      }
      idx = text.indexOf(ex, idx + ex.length);
    }
  }

  const unlitFixtures = new Set<string>();
  const allLights = [
    ...(input.prevShot.performanceSheet?.continuityOut?.lights ?? []),
    ...(input.prevShot.performanceSheet?.continuityIn?.lights ?? []),
    ...(input.nextShot.performanceSheet?.continuityIn?.lights ?? []),
  ];
  for (const l of allLights) {
    if (l.state === "unlit" && l.fixture.trim()) unlitFixtures.add(l.fixture.trim());
  }
  for (const fx of unlitFixtures) {
    const escaped = fx.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const litMention = new RegExp(`${escaped}[^。；\\n]{0,12}(亮起|点亮|发光|燃起|明亮|通明)`);
    const m = litMention.exec(text);
    if (m) {
      const snippet = m[0];
      if (!/(不亮|未亮|没亮|熄灭|勿亮|切勿|严禁|保持熄)/.test(snippet)) {
        issues.push(`场记锁定「${fx}」为熄灭状态（unlit），但提示词疑似描述了其亮起（${snippet}）`);
      }
    }
  }
  return issues;
}

export function computeInsertTimelineImpact(
  workspace: ProjectWorkspace,
  episodeId: string,
  prevShotId: string,
  candidateDurationSec = 3,
): SeamTimelineImpact {
  const epShots = workspace.shots
    .filter((s) => s.episodeId === episodeId)
    .sort((a, b) => a.orderIndex - b.orderIndex);
  const prevIdx = epShots.findIndex((s) => s.id === prevShotId);
  let cutTimeSec = 0;
  for (let i = 0; i <= prevIdx && i < epShots.length; i += 1) {
    cutTimeSec += resolveShotTrimWindow(epShots[i]!).effectiveDurationSec;
  }
  cutTimeSec = Number(cutTimeSec.toFixed(2));
  const downstreamShotCount = prevIdx >= 0 ? Math.max(0, epShots.length - (prevIdx + 1)) : 0;
  const ep = workspace.episodes.find((e) => e.id === episodeId);
  const affectedSubtitleCueCount = (ep?.subtitleCues ?? []).filter((c) => c.startSec >= cutTimeSec - 0.05).length;
  const affectedBgmCueCount = (ep?.bgmCues ?? []).filter((c) => c.endShotIndex > prevIdx).length;
  const durLabel = `${Number(Math.max(0.5, candidateDurationSec).toFixed(1))}s`;
  return {
    placement: "insert_between",
    cutTimeSec,
    downstreamShotCount,
    affectedSubtitleCueCount,
    affectedBgmCueCount,
    willShiftTimeline: true,
    summary: `将在第 ${prevIdx + 1} 镜后（${cutTimeSec.toFixed(1)}s）插入 ${durLabel} 过渡镜：后续 ${downstreamShotCount} 镜序号顺移 +1，切点后 ${affectedSubtitleCueCount} 条整集字幕时间轴将顺移 +${durLabel}，跨接缝的 ${affectedBgmCueCount} 段配乐区间将同步更新。`,
  };
}
