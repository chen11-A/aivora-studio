import { isKnownValue, resolveShotEffectiveZone } from "./continuity-validator";
import { resolveShotSceneAsset } from "./prompt-compiler";
import { resolveShotContinuityPlan } from "./shot-seam-helpers";
import type { ProjectWorkspace, Shot } from "./types/domain";

const ACTION_CLAUSE_SPLIT = /[，。；、！？,;.!?]+|\s*(?:随后|然后|接着|突然|紧接着|同时|再)\s*/;
const ACTION_VERB_RE = /转身|推门|拔剑|冲|扑|抬手|举|抓|摔|跑|跃|挥|踢|抱|拉|拍|砸|递|倒|落泪|冷笑|瞪|点头|摇头|起身|坐下|走近|后退|掀|扔|躲/;

/**
 * Counts distinct chronological visual beats in a shot (either from saved Performance Sheet
 * beats or action clauses in visualPrompt) to catch AI-video motion overload BEFORE paying compute.
 */
export function estimateShotActionBeatCount(visualPrompt: string, perfBeatCount: number): number {
  if (perfBeatCount > 0) return perfBeatCount;
  const clauses = visualPrompt
    .split(ACTION_CLAUSE_SPLIT)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2);
  let activeClauses = 0;
  for (const c of clauses) {
    if (ACTION_VERB_RE.test(c)) activeClauses += 1;
  }
  return activeClauses;
}

export type FirstLastRecommendation = "add_mid_keyframe" | "split_two_shots" | "extend_duration";

export type FirstLastFeasibilityReport = {
  applicable: boolean;
  risk: "low" | "medium" | "high";
  reasons: string[];
  recommendations: FirstLastRecommendation[];
  summary: string;
};

const RECOMMENDATION_LABELS: Record<FirstLastRecommendation, string> = {
  add_mid_keyframe: "补一个中间关键帧",
  split_two_shots: "拆成两个连续镜头",
  extend_duration: "拉长本镜时长",
};

export function formatFirstLastRecommendations(recs: ReadonlyArray<FirstLastRecommendation>): string {
  return recs.map((r) => RECOMMENDATION_LABELS[r]).join(" / ");
}

/**
 * Deterministic pre-generation physical feasibility check for `first_last` bridging shots (v3.2 P0-2).
 * Catches combinations where start/end frames are too far apart spatially, visually, or temporally
 * for current video models to interpolate cleanly (preventing morph/crossfade waste BEFORE paying).
 */
export function evaluateFirstLastFeasibility(
  workspace: ProjectWorkspace,
  shot: Shot,
): FirstLastFeasibilityReport {
  const isFirstLast = shot.videoGenMode === "first_last" && Boolean(shot.endFrameMediaPath);
  if (!isFirstLast) {
    return { applicable: false, risk: "low", reasons: [], recommendations: [], summary: "" };
  }

  const reasons: string[] = [];
  const recs = new Set<FirstLastRecommendation>();
  let score = 0;

  const plan = resolveShotContinuityPlan(shot);
  const inZone = resolveShotEffectiveZone(workspace, shot, "in").zoneLabel;
  const outZone = resolveShotEffectiveZone(workspace, shot, "out").zoneLabel;
  const inScene = resolveShotSceneAsset(workspace, shot, "in");
  const outScene = resolveShotSceneAsset(workspace, shot, "out");
  const zoneChanged =
    (isKnownValue(inZone) && isKnownValue(outZone) && inZone !== outZone) ||
    Boolean(inScene && outScene && inScene.id !== outScene.id);

  const allowedChanges = plan?.allowedChanges ?? [];
  const hasExplicitZoneChange = allowedChanges.some((c) => c.kind === "zone_change");
  const hasLightChange = allowedChanges.some((c) => c.kind === "light_change");
  const durationSec = Math.max(1, Number(shot.durationSec || 4));

  // 1. Cross-zone / different scene architecture between start & end frames
  if (zoneChanged) {
    score += hasExplicitZoneChange ? 2 : 3;
    reasons.push(
      hasExplicitZoneChange
        ? `首尾帧跨越空间区域（${inZone || inScene?.name} → ${outZone || outScene?.name}），单镜桥接极易退化成交叉淡化`
        : `首尾帧位于不同空间/场景（${inZone || inScene?.name} → ${outZone || outScene?.name}），缺少可解释的物理过渡`,
    );
    recs.add("split_two_shots");
    if (durationSec < 6) recs.add("extend_duration");
  }

  // 2. Simultaneous heavy camera move + character/light changes in short duration
  const activeCameraMove = shot.cameraMove && shot.cameraMove !== "固定";
  const inChars = plan?.continuityIn?.characters?.length ?? 0;
  const outChars = plan?.continuityOut?.characters?.length ?? 0;
  const charCountChanged = inChars > 0 && outChars > 0 && inChars !== outChars;
  if (activeCameraMove && (hasLightChange || charCountChanged) && durationSec < 6) {
    score += 2;
    reasons.push(
      `仅 ${durationSec}s 时长内同时叠加「${shot.cameraMove}」运镜与${charCountChanged ? "人物进出画" : "光影突变"}，首尾帧易出现画面叠化或人物瞬移`,
    );
    recs.add("extend_duration");
    recs.add("add_mid_keyframe");
  }

  // 3. Action beat density overload inside first_last window
  const perfBeats = shot.performanceSheet?.beats?.length ?? 0;
  const estBeats = estimateShotActionBeatCount(shot.visualPrompt, perfBeats);
  const safeBridgeBeats = Math.max(2, Math.floor(durationSec * 0.75));
  if (estBeats > safeBridgeBeats) {
    score += 2;
    reasons.push(`首尾帧间包含约 ${estBeats} 个动作拍（${durationSec}s 建议 ≤ ${safeBridgeBeats} 拍），模型难以一次走完物理路径`);
    recs.add("add_mid_keyframe");
    recs.add("split_two_shots");
  }

  // 4. Short duration with missing bridge motion instructions
  const hasBridgeDescription = Boolean(
    shot.performanceSheet?.beats?.length ||
      shot.visualPrompt.trim().length >= 12,
  );
  if (!hasBridgeDescription) {
    score += 1;
    reasons.push("首尾帧模式缺少中间动作路径描述，模型容易只做生硬淡入淡出");
    recs.add("add_mid_keyframe");
  }

  const risk: FirstLastFeasibilityReport["risk"] =
    score >= 3 ? "high" : score >= 1 ? "medium" : "low";
  const recommendations = Array.from(recs);
  const summary =
    risk === "low"
      ? "首尾帧物理过渡可行性良好"
      : `首尾帧退化淡化风险（${risk === "high" ? "高" : "中"}）：${reasons[0]}；建议${formatFirstLastRecommendations(recommendations)}。`;

  return { applicable: true, risk, reasons, recommendations, summary };
}
