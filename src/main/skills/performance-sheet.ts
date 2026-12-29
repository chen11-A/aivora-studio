import { techniqueLine, techniqueIssue } from "../../shared/technique-line";
import { suppressFaceDirection } from "../../shared/prompt-compiler-focus";
import { compileSpatialBlockingPromptLine, describeCameraTrajectoryPrompt } from "../../shared/spatial-camera-axis";
import { isSvgPlaceholderPath, resolveConfirmedFirstFrameTake } from "../../shared/media-selection";
import {
  evaluatePerformanceSheetState,
  computePerformanceSheetDependencyDigest,
  extractAlignedShotScriptText,
  performanceContractConflict,
} from "../../shared/performance-sheet";
import {
  hasNoVisiblePeople,
  resolveSceneLightingNotes,
  resolveShotSceneAsset,
  resolveVisualFocus,
} from "../../shared/prompt-compiler";
import type { ProjectWorkspace, Shot } from "../../shared/types/domain";
import {
  PERFORMANCE_PROFILE_META,
  recommendPerformanceProfile,
  ShotPerformanceSheetSchema,
  type MotionAmplitude,
  type PerformanceProfile,
  type ShotPerformanceBeat,
  type ShotPerformanceSheet,
} from "../../shared/types/performance-sheet";
import { prepareActiveSkill, SkillSelectionChanged } from "./active-skills";
import { buildOfflineActionBeats, hasExplicitHandAction } from "./offline-action-beats";
import { isSpeakerOffscreen } from "./onscreen-characters";
import {
  buildHandObjectContactOfflineDraft,
  buildMicroCloseupOfflineDraft,
  buildProfileDirective,
  parsePerformanceSheetJson,
  PERFORMANCE_SHEET_SYSTEM_PROMPT,
} from "./performance-sheet-profiles";

export { parsePerformanceSheetJson, PERFORMANCE_SHEET_SYSTEM_PROMPT };

export function buildPerformanceSheetUserPrompt(
  workspace: ProjectWorkspace,
  shot: Shot,
  requestedProfile?: PerformanceProfile,
): string {
  const profile = requestedProfile ?? recommendPerformanceProfile(shot);
  const scene = workspace.scenes.find((s) => s.id === shot.sceneId);
  const locAsset = resolveShotSceneAsset(workspace, shot);
  const lightingNotes = resolveSceneLightingNotes(workspace, shot);
  const visibleChars = suppressFaceDirection(shot.visualPrompt) ? [] : shot.characterAssetIds
    .map((id) => workspace.assets.find((a) => a.id === id))
    .filter((a): a is NonNullable<typeof a> => Boolean(a && a.kind === "character"));
  const alignedScript = extractAlignedShotScriptText(workspace, shot);
  const firstFrame = resolveConfirmedFirstFrameTake(shot, workspace.takes);
  const hasRealFirstFrame = Boolean(firstFrame && !isSvgPlaceholderPath(firstFrame.mediaPath));
  const spatialPreview = Boolean(
    firstFrame &&
      (firstFrame.providerInfo.includes("[3D预演垫图]") ||
        firstFrame.mediaPath === shot.spatialBlocking?.bakedFirstFramePath),
  );
  const spatialPlan = shot.spatialBlocking
    ? `${describeCameraTrajectoryPrompt(shot.spatialBlocking)}；${compileSpatialBlockingPromptLine(shot.spatialBlocking, shot.visualPrompt, shot.characterAssetIds)}`
    : "";

  const epShots = workspace.shots
    .filter((s) => s.episodeId === shot.episodeId)
    .sort((a, b) => a.orderIndex - b.orderIndex);
  const idx = epShots.findIndex((s) => s.id === shot.id);
  const prevShot = idx > 0 && epShots[idx - 1]?.sceneId === shot.sceneId ? epShots[idx - 1] : null;
  const nextShot =
    idx >= 0 && idx < epShots.length - 1 && epShots[idx + 1]?.sceneId === shot.sceneId
      ? epShots[idx + 1]
      : null;

  const offscreenVoice = Boolean(
    shot.dialogue.trim() &&
      shot.speaker.trim() &&
      (isSpeakerOffscreen(`${alignedScript}\n${shot.visualPrompt}`, shot.speaker) ||
        (shot.speakerAssetId && !shot.characterAssetIds.includes(shot.speakerAssetId))),
  );

  const lines = [
    `画幅与画风：${workspace.project.aspectRatio}${workspace.project.stylePreset ? ` · ${workspace.project.stylePreset}` : ""}`,
    `当前镜头：${shot.title}`,
    `景别 / 运镜 / 时长：${shot.scale} · ${shot.cameraMove} · ${shot.durationSec} 秒`,
    spatialPlan ? `空间预演方案（尚非实拍事实；如与镜头运镜冲突须请作者确认）：${spatialPlan}` : "",
    buildProfileDirective(profile, shot),
    shot.performanceSheet?.technique ? techniqueLine(shot.performanceSheet.technique) + "。按此安排动作，勿复制标题或复述要求。" : "",
    `首帧状态：${spatialPreview ? "已选 3D 预演垫图，仅供构图参考，不是真实拍摄或最终画面" : hasRealFirstFrame ? "已有首帧素材（来源及实际内容需核对）" : "暂无首帧图"}`,
    scene
      ? `所属场次与场景：${scene.title}${locAsset ? `（已确认场景：${locAsset.name}${locAsset.description ? ` - ${locAsset.description}` : ""}）` : ""}`
      : "",
    lightingNotes ? `场次光影与光学基调（必须保持稳定）：${lightingNotes}` : "",
    visibleChars.length > 0
      ? `已确认在场角色（仅以下角色可出现在画面动作中）：${visibleChars.map((c) => `${c.name}${c.description ? `（${c.description}）` : ""}`).join("；")}`
      : "已确认在场角色：未单独绑定（严格按本镜描述，勿增补新人物）",
    alignedScript ? `对应剧本原文：\n${alignedScript}` : "",
    `本镜画面描述：${shot.visualPrompt.trim() || shot.title}`,
    shot.dialogue.trim()
      ? `本镜台词（不得改动）：${shot.speaker ? `${shot.speaker}${offscreenVoice ? "（画外音，不入画）" : ""}：` : ""}${shot.dialogue.trim()}`
      : "本镜台词：无（人物不说话）",
    prevShot
      ? `同场上一镜参考：${prevShot.visualPrompt.trim() || prevShot.title}${prevShot.performanceSheet?.endingState ? `｜上一镜计划收镜（仅供参考，非已生成视频实拍事实）：${prevShot.performanceSheet.endingState}` : ""}`
      : "",
    nextShot ? `同场下一镜参考：${nextShot.visualPrompt.trim() || nextShot.title}` : "",
  ];

  return lines.filter(Boolean).join("\n");
}

function fmtSec(n: number): string {
  return Number(n.toFixed(1)).toFixed(1);
}

function splitActionClauses(raw: string): string[] {
  return raw
    .split(/[，,。！？!?；;、]+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2);
}

/**
 * Grounded offline fallback generator (used when no script LLM is configured).
 * Strictly derives beats from the shot's actual text & props/verbs — NEVER injects
 * a hardcoded blinking or head-turn template onto unrelated actions (such as placing a key).
 */
export function buildOfflinePerformanceSheet(
  workspace: ProjectWorkspace,
  shot: Shot,
  requestedProfile?: PerformanceProfile,
): ShotPerformanceSheet {
  const profile = requestedProfile ?? recommendPerformanceProfile(shot);
  const alignedScript = extractAlignedShotScriptText(workspace, shot);
  const combined = `${alignedScript} ${shot.visualPrompt}`.trim() || shot.title;
  const dur = Math.max(1, Number(shot.durationSec || 4));
  if (requestedProfile === "hand_object_contact" && shot.durationSec >= 1 && !hasNoVisiblePeople(shot.visualPrompt) && !/\d+(?:\.\d+)?\s*[-–~至]/.test(shot.visualPrompt)) {
    const contact = buildHandObjectContactOfflineDraft({ shot, dur, keepConstraints: [] });
    return ShotPerformanceSheetSchema.parse({
      ...contact,
      sourceMode: "offline_draft",
      providerSummary: "本地手物接触 4 阶段模板（需作者复核）",
      dependencyDigest: computePerformanceSheetDependencyDigest(workspace, shot),
      updatedAt: new Date().toISOString(),
    });
  }
  const focus = resolveVisualFocus(shot.visualPrompt);
  const objectsOnly = hasNoVisiblePeople(shot.visualPrompt);
  if (focus === "hand" || focus === "object" || objectsOnly ||
      (focus === "unknown" && hasExplicitHandAction(shot.visualPrompt))) {
    const source = shot.visualPrompt.trim() ? shot.visualPrompt : shot.title;
    const draft = buildOfflineActionBeats(source, shot.durationSec);
    return ShotPerformanceSheetSchema.parse({
      profile,
      amplitude: "restrained",
      intent: objectsOnly ? "只核对可见物件、遮挡与切点。" : "按画面描述核对接触、遮挡及切点，未描述的表演由作者决定。",
      openingState: "以画面描述和参考图中的可见状态为准，接触关系待作者核对。",
      beats: draft.beats,
      keepConstraints: ["保持画面描述中的接触、遮挡与空间关系，不补写不可见人物表演。", ...draft.constraints],
      endingState: draft.endingState || "按最后一拍确认收镜状态，再核对接缝。",
      sourceMode: "offline_draft",
      providerSummary: draft.needsTimingReview
        ? "本地动作草稿（原文时间与镜长或相邻拍不一致，请核对时间）"
        : "本地动作草稿（按原文分拍，未指定的时长为建议值，需作者确认）",
      dependencyDigest: computePerformanceSheetDependencyDigest(workspace, shot),
      updatedAt: new Date().toISOString(),
    });
  }
  const locAsset = resolveShotSceneAsset(workspace, shot);
  const visibleNames = shot.characterAssetIds
    .map((id) => workspace.assets.find((a) => a.id === id && a.kind === "character")?.name)
    .filter((n): n is string => Boolean(n));
  const subject = visibleNames[0] || "主体人物";
  const silentShot =
    !shot.dialogue.trim() ||
    /(?:不说话|沉默|闭口|无声|没有说话|一言不发)/.test(combined) ||
    Boolean(
      shot.speaker.trim() &&
        isSpeakerOffscreen(`${alignedScript}\n${shot.visualPrompt}`, shot.speaker),
    );

  const keepConstraints: string[] = [];
  if (shot.cameraMove === "固定") {
    keepConstraints.push("机位与景别保持固定，背景墙面与陈设不随主体动作平移或缩放");
  } else {
    keepConstraints.push(`运镜严格保持「${shot.cameraMove}」平稳推进，不发生意外跳切或焦平面抽动`);
  }
  keepConstraints.push("人物五官、衣着、主光方向及画面已有局部特征随身体自然移动，不换位、不重绘");
  if (silentShot) {
    keepConstraints.push("在场人物全程闭口不张嘴，不做多余口型或夸张表情");
  }
  if (locAsset?.name) {
    keepConstraints.push(`场景空间关系与「${locAsset.name}」参考保持一致，不凭空增减新道具或新人物`);
  }

  const forbidHeadTurn = /(?:不回头|别回头|不要回头|不转头|别转头|头不动|不要转头|不回望)/.test(combined);
  const eyesOnly = /(?:只动眼|只移视线|只转眼|只抬眼|仅动眼|仅移视线|只用眼神)/.test(combined);
  const forbidBodyMove = /(?:不动身|身体不动|身子不动|站着不动|坐着不动|保持不动)/.test(combined);

  if (forbidHeadTurn) {
    keepConstraints.push("头部与颈部严格保持原朝向，不回头、不转头");
  }
  if (eyesOnly) {
    keepConstraints.push("仅以眼珠/视线移动完成反应，头部、肩背与躯干保持静止");
  }
  if (forbidBodyMove) {
    keepConstraints.push("躯干与站位保持静止，不发生多余位移");
  }

  const isSoundTrigger = /(?:听见|听到|传来|响起|门响|动静|声响|声音)/.test(combined);
  const hasLookVerb = /(?:回望|回头|转头|看去|望向|看向|抬眼|抬头|视线|眼神|动眼)/.test(combined);
  const isPropAction = /(?:放在|放下|放钥匙|摆在|递给|递出|推给|掏出|拿起|捡起|合上|推开|关上|握紧|攥紧|收手)/.test(
    combined,
  );
  const rawClauses = splitActionClauses(shot.visualPrompt.trim() || shot.title);
  // Strip pure negation-only trailing clauses (already captured in keepConstraints) when ordering visible beats
  const orderedClauses = rawClauses.filter(
    (c) => !/^(?:不说话|别说话|沉默|闭口|不回头|别回头|不转头|不要回头)$/.test(c.trim()),
  );
  // Multi-stage composite story (e.g. "放钥匙、收手、听门响才抬眼") MUST preserve every action in order!
  const isCompositeSequence = isPropAction && (isSoundTrigger || hasLookVerb) && orderedClauses.length >= 2;

  let intent: string;
  let openingState: string;
  let beats: ShotPerformanceBeat[];
  let endingState: string;

  if (
    profile === "hand_object_contact" &&
    !isCompositeSequence &&
    !eyesOnly &&
    !forbidHeadTurn &&
    !isSoundTrigger
  ) {
    const contact = buildHandObjectContactOfflineDraft({ shot, dur, keepConstraints });
    return ShotPerformanceSheetSchema.parse({
      ...contact,
      sourceMode: "offline_draft",
      providerSummary: "本地手物接触 4 阶段模板（需作者复核）",
      dependencyDigest: computePerformanceSheetDependencyDigest(workspace, shot),
      updatedAt: new Date().toISOString(),
    });
  }

  if (isCompositeSequence) {
    const activeClauses = orderedClauses.slice(0, 4);
    const step = dur / activeClauses.length;
    intent = `按「${activeClauses.join(" → ")}」的先后顺序完整交代道具动作与听觉反应，不遗漏前序手部细节`;
    openingState = `${shot.scale}起幅，${subject}手部与道具位置关系明确，姿态稳定，准备依次展开动作`;
    beats = activeClauses.map((clause, i) => {
      const tStart = fmtSec(i * step);
      const tEnd = fmtSec(i === activeClauses.length - 1 ? dur : (i + 1) * step);
      const isReactionClause = /(?:听|响|动静|抬眼|回望|看|视线)/.test(clause);
      if (isReactionClause) {
        const reactionDetail =
          forbidHeadTurn || eyesOnly
            ? `听到外部声响后先顿住约 0.4 秒，随后「${clause}」（头部保持原朝向不回头，仅移动视线）`
            : `听到外部声响后原有动作收住停顿约 0.4 秒，随后顺势完成「${clause}」并减速定格`;
        return { order: i + 1, timeRange: `${tStart}-${tEnd}s`, action: reactionDetail };
      }
      if (/收手|松开|撤回/.test(clause)) {
        return {
          order: i + 1,
          timeRange: `${tStart}-${tEnd}s`,
          action: `手指依次松开并轻缓完成「${clause}」，道具静止留在原位不滑动`,
        };
      }
      return {
        order: i + 1,
        timeRange: `${tStart}-${tEnd}s`,
        action: `${subject}手部发力平稳完成「${clause}」，接触落点清晰且伴随短暂落稳停顿`,
      };
    });
    const lastClause = activeClauses.at(-1) ?? shot.title;
    endingState =
      forbidHeadTurn || eyesOnly
        ? `前序道具动作已稳妥落位，${subject}在「${lastClause}」后保持原头位与视线定格，不回头、双唇闭合`
        : `前序道具动作已稳妥落位，${subject}在「${lastClause}」后停稳定格，画面平稳收镜`;
  } else if (eyesOnly || (forbidHeadTurn && hasLookVerb)) {
    const t1 = Math.min(dur * 0.35, 1.3);
    const t2 = Math.min(dur * 0.78, dur - 0.5);
    const pauseSec = Math.max(0.4, Math.min(0.8, Number((t1 * 0.6).toFixed(1))));
    intent = `严格遵守「仅动视线、不回头」的克制表演，通过停顿与眼珠偏转传递${subject}的警觉`;
    openingState = `${shot.scale}起幅，${subject}头部与肩背静止朝前，双唇闭合，视线落在原方向`;
    beats = [
      {
        order: 1,
        timeRange: `0.0-${fmtSec(t1)}s`,
        action: `${subject}察觉异动后呼吸微滞、原地停顿约 ${pauseSec} 秒，头部与颈部纹丝不动`,
      },
      {
        order: 2,
        timeRange: `${fmtSec(t1)}-${fmtSec(t2)}s`,
        action: `头部严格保持原朝向不回头、不转头，仅眼珠缓慢向侧后/目标方向偏转试探`,
      },
      {
        order: 3,
        timeRange: `${fmtSec(t2)}-${fmtSec(dur)}s`,
        action: `视线停在目标方向保持约 ${fmtSec(Math.max(0.4, dur - t2))} 秒静默观察，脸颊与下颌始终不转动`,
      },
    ];
    endingState = `${subject}头部维持开场原朝向未转、绝未回头，仅目光定在目标方向，双唇闭合收镜`;
  } else if (isSoundTrigger && hasLookVerb) {
    const t1 = Math.min(dur * 0.3, 1.2);
    const t2 = Math.min(dur * 0.78, dur - 0.5);
    const pauseSec = Math.max(0.4, Math.min(0.8, Number((t1 * 0.6).toFixed(1))));
    intent = `通过「听觉触发 → 短暂停顿 → 先眼后头回望」的克制节奏，表现${subject}被外部动静打断后的警觉与确认`;
    openingState = `${shot.scale}起幅，${subject}保持原有静止姿态，身体稳定未转，口唇闭合`;
    beats = [
      {
        order: 1,
        timeRange: `0.0-${fmtSec(t1)}s`,
        action: `${subject}受外部动静触发后原有动作瞬间收住，原地停顿约 ${pauseSec} 秒，肩背与呼吸轻微一滞，不急于转头`,
      },
      {
        order: 2,
        timeRange: `${fmtSec(t1)}-${fmtSec(t2)}s`,
        action: `停顿后视线先朝动静方向移动，随后颈部与头部缓缓跟进回望，躯干只做小幅协同转向，衣物与发梢略晚半拍跟随`,
      },
      {
        order: 3,
        timeRange: `${fmtSec(t2)}-${fmtSec(dur)}s`,
        action: `回望到位后头部减速停稳，目光定在目标方向保持约 ${fmtSec(Math.max(0.4, dur - t2))} 秒静默观察`,
      },
    ];
    endingState = `${subject}维持回望后的定格朝向，目光停在门/声源方向，双唇闭合，画面平稳收镜`;
  } else if (isPropAction) {
    const t1 = Math.min(dur * 0.32, 1.3);
    const t2 = Math.min(dur * 0.72, dur - 0.6);
    const desc = shot.visualPrompt.trim() || shot.title;
    intent = `清晰呈现「${desc.slice(0, 26)}」的手部发力、接触落点与收手停顿，让观众看清道具与空间的物理关系`;
    openingState = `${shot.scale}构图，${subject}与目标接触面位置关系明确，手臂尚未完全落位`;
    beats = [
      {
        order: 1,
        timeRange: `0.0-${fmtSec(t1)}s`,
        action: `${subject}手臂带动道具朝目标落点平稳移动，手腕与肩部顺势跟随，动作起势清晰不突兀`,
      },
      {
        order: 2,
        timeRange: `${fmtSec(t1)}-${fmtSec(t2)}s`,
        action: `到达落点前手腕轻微减速并完成「${desc.slice(0, 22)}」，接触瞬间停顿约 0.4 秒确认道具稳妥贴合接触面`,
      },
      {
        order: 3,
        timeRange: `${fmtSec(t2)}-${fmtSec(dur)}s`,
        action: `手指依次松开并轻缓收回，道具静止留在原位不滑动，人物姿态随之落稳`,
      },
    ];
    endingState = `道具稳妥停留在目标位置，${subject}手部已完成收势，空间构图与重心保持稳定`;
  } else if (profile === "micro_closeup") {
    const micro = buildMicroCloseupOfflineDraft({
      shot,
      subject,
      dur,
      silentShot,
      forbidHeadTurn,
      eyesOnly,
      keepConstraints,
    });
    return ShotPerformanceSheetSchema.parse({
      ...micro,
      sourceMode: "offline_draft",
      providerSummary: "本地单镜表演单草稿（特写微表演档 · 可直接编辑或配置文本模型生成 AI 表演单）",
      dependencyDigest: computePerformanceSheetDependencyDigest(workspace, shot),
      updatedAt: new Date().toISOString(),
    });
  } else {
    const activeClauses = orderedClauses.length > 0 ? orderedClauses.slice(0, 4) : [shot.title];
    const step = dur / activeClauses.length;
    intent = `在 ${dur} 秒内用连贯可见的动作推进「${(shot.visualPrompt.trim() || shot.title).slice(0, 32)}」`;
    openingState = `${shot.scale}起幅，${subject}位于初始站位与朝向，准备进入第一个动作`;
    beats = activeClauses.map((clause, i) => ({
      order: i + 1,
      timeRange: `${fmtSec(i * step)}-${fmtSec(i === activeClauses.length - 1 ? dur : (i + 1) * step)}s`,
      action:
        i === activeClauses.length - 1
          ? `完成「${clause}」，动作减速落稳并保留约 0.4 秒收势停顿`
          : `依次展开「${clause}」，写清先动部位与身体/衣物的自然跟随`,
    }));
    endingState = `${subject}在「${activeClauses.at(-1)}」完成后稳定停住，视线与姿态落在明确收势状态`;
  }

  const resolvedAmplitude: MotionAmplitude =
    profile === "micro_closeup" || eyesOnly || forbidHeadTurn
      ? "restrained"
      : PERFORMANCE_PROFILE_META[profile].defaultAmplitude;

  return ShotPerformanceSheetSchema.parse({
    profile,
    amplitude: resolvedAmplitude,
    intent,
    openingState,
    beats,
    keepConstraints,
    endingState,
    sourceMode: "offline_draft",
    providerSummary: `本地单镜表演单草稿（${PERFORMANCE_PROFILE_META[profile].label}档 · 可直接编辑或配置文本模型生成 AI 表演单）`,
    dependencyDigest: computePerformanceSheetDependencyDigest(workspace, shot),
    updatedAt: new Date().toISOString(),
  });
}

export interface PerformanceSheetTextRunner {
  (input: {
    projectId: string;
    shotId: string;
    purpose: string;
    systemPrompt: string;
    userPrompt: string;
    maxOutputTokens: number;
    beforeDispatch?: () => void;
  }): Promise<
    | { ok: true; rawText: string; providerSummary: string }
    | { ok: false; message: string; budgetBlocked?: boolean; authBlocked?: boolean }
  >;
}

export async function runPerformanceSheetProposal(opts: {
  currentWorkspace?: () => ProjectWorkspace;
  workspace: ProjectWorkspace;
  shotId: string;
  profile?: PerformanceProfile;
  hasScriptRouting: boolean;
  runTextModel: PerformanceSheetTextRunner;
}): Promise<{ ok: boolean; sheet?: ShotPerformanceSheet; message: string }> {
  const shot = opts.workspace.shots.find((s) => s.id === opts.shotId);
  if (!shot) return { ok: false, message: "镜头不存在" };
  const technique = shot.performanceSheet?.technique;
  if (technique) {
    const issue = techniqueIssue(technique, opts.workspace.project.id, shot.id);
    if (issue || evaluatePerformanceSheetState(opts.workspace, shot).status !== "ready")
      return { ok: false, message: issue ?? "请先复核本镜技法与已采用表演单。" };
  }
  const resolvedProfile = opts.profile ?? recommendPerformanceProfile(shot);
  const profileLabel = PERFORMANCE_PROFILE_META[resolvedProfile].label;
  const localDraft = (message: string) => {
    try {
      const sheet = buildOfflinePerformanceSheet(opts.workspace, shot, opts.profile);
      if (technique) sheet.technique = technique;
      return { ok: true, sheet, message };
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : "生成本地动作草稿失败，请核对画面描述。" };
    }
  };
  if (!opts.hasScriptRouting) {
    return localDraft(`已生成本地单镜表演单草稿（${profileLabel} · 可编辑并采纳）`);
  }
  try {
    const { skill: activeSkill, assertCurrent: checkSkill } = prepareActiveSkill(opts.workspace.dirPath, "storyboard");
    const assertCurrent = () => {
      checkSkill();
      if (!technique || !opts.currentWorkspace) return;
      const ws = opts.currentWorkspace();
      const live = ws.shots.find(s => s.id === shot.id && s.episodeId === shot.episodeId);
      if (!live || ws.dirPath !== opts.workspace.dirPath || ws.project.id !== opts.workspace.project.id ||
          JSON.stringify(live.performanceSheet) !== JSON.stringify(shot.performanceSheet) ||
          evaluatePerformanceSheetState(ws, live).status !== "ready")
        throw new Error("本镜技法或表演单已变化，请重新核对。");
    };
    const systemPrompt = activeSkill
      ? `${PERFORMANCE_SHEET_SYSTEM_PROMPT}\n\n${activeSkill.block}`
      : PERFORMANCE_SHEET_SYSTEM_PROMPT;
    const aiRes = await opts.runTextModel({
      projectId: opts.workspace.project.id,
      shotId: shot.id,
      purpose: `单镜表演单：${shot.title}`,
      systemPrompt,
      userPrompt: buildPerformanceSheetUserPrompt(opts.workspace, shot, resolvedProfile),
      maxOutputTokens: 2048,
      beforeDispatch: assertCurrent,
    });
    assertCurrent();
    if (!aiRes.ok) {
      if (aiRes.budgetBlocked || aiRes.authBlocked) return { ok: false, message: aiRes.message };
      return localDraft(`${aiRes.message}，已切换本地表演单草稿`);
    }
    const sheet = parsePerformanceSheetJson(
      aiRes.rawText,
      opts.workspace,
      shot,
      aiRes.providerSummary,
      resolvedProfile,
    );
    if (technique) sheet.technique = technique;
    const conflict = performanceContractConflict(shot.visualPrompt, sheet, shot.negativePrompt);
    if (conflict) return { ok: false, message: `AI 表演单与镜头约束冲突：${conflict}` };
    return {
      ok: true,
      sheet,
      message: `已生成 AI 单镜表演单（${profileLabel} · 可编辑并采纳）`,
    };
  } catch (error) {
    if (error instanceof SkillSelectionChanged || technique) return { ok: false, message: error instanceof SkillSelectionChanged ? error.message : "技法或表演单请求未完成，请复核后再试。" };
    return localDraft("AI 表演单解析失败，已回退本地表演单草稿");
  }
}
