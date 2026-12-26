import type { FirstLastFeasibilityReport } from "../../shared/first-last-feasibility";
import type {
  InjectedRefSummary,
  MissingRequiredRefSummary,
  PreprodCheckItem,
} from "../../shared/types/jobs";
import type { LivePreprodEnrichment } from "./live-preprod-gate";

/**
 * Ticket A3: Builds an honest, transparent list of pre-production checks for `GenerationPlan`.
 * Contract: NEVER display an unevaluated check as `"passed"` — legacy projects or skipped
 * gates MUST explicitly surface `"not_evaluated"` with plain Chinese explanation.
 */
export function buildPreprodChecks(input: {
  kind: "image" | "video" | "speech";
  isPortrait: boolean;
  scriptStale: boolean;
  hasScriptDigest?: boolean;
  flowExportOnly?: boolean;
  injectedRefs: InjectedRefSummary[];
  missingRequiredRefs: MissingRequiredRefSummary[];
  continuityDirectives: string[];
  preprod: LivePreprodEnrichment;
  hasVisualSpec: boolean;
  storyFactBound: boolean;
  storyFactMessage?: string;
  firstLastFeasibility?: FirstLastFeasibilityReport | null;
  modelId: string;
  modelPolicyNotice: string | null;
  blockingReason: string | null;
}): PreprodCheckItem[] {
  const checks: PreprodCheckItem[] = [];

  // 1. Script sync
  if (input.isPortrait) {
    checks.push({ id: "script_sync", label: "剧本同步", status: "not_evaluated", detail: "资产定妆图不依赖单集剧本同步" });
  } else if (input.scriptStale) {
    checks.push({ id: "script_sync", label: "剧本同步", status: "blocked", detail: "剧本已改动且尚未重新拆镜，已拦截防浪费算力", repairStage: "script" });
  } else if (!input.hasScriptDigest) {
    checks.push({ id: "script_sync", label: "剧本同步", status: "not_evaluated", detail: "缺少已采纳剧本的摘要，请核对原文与镜头。" });
  } else {
    checks.push({ id: "script_sync", label: "剧本同步", status: "passed", detail: "当前分镜与剧本一致" });
  }

  // 2. Locked references
  if (input.kind === "speech" || input.isPortrait) {
    checks.push({ id: "locked_refs", label: "定妆与参考图", status: "not_evaluated", detail: input.kind === "speech" ? "配音任务不使用视觉参考图" : "定妆生成本身不依赖角色参考锁定" });
  } else if (input.missingRequiredRefs.length > 0) {
    const names = input.missingRequiredRefs.map((r) => r.name).join("、");
    checks.push({ id: "locked_refs", label: "定妆与参考图", status: "blocked", detail: `缺少必需锁定参考：${names}`, repairStage: "cast" });
  } else if (input.injectedRefs.length > 0) {
    checks.push({ id: "locked_refs", label: "定妆与参考图", status: "passed", detail: `已绑定 ${input.injectedRefs.length} 项锁定参考资产` });
  } else {
    checks.push({ id: "locked_refs", label: "定妆与参考图", status: "not_evaluated", detail: "本镜未绑定角色/场景锁定图（未做外观锁定约束）", repairStage: "cast" });
  }

  // 3. Stage Coordinator pre-production gate (Animatic & Art Lock)
  const audit = input.preprod.audit;
  if (input.kind !== "video" || input.isPortrait) {
    checks.push({ id: "stage_coordinator", label: "前期分镜与美术门禁", status: "not_evaluated", detail: "仅在视频生成阶段校验动态故事板与美术定妆门禁" });
  } else if (!audit || !audit.hasV2PreprodState) {
    checks.push({ id: "stage_coordinator", label: "前期分镜与美术门禁", status: "not_evaluated", detail: "当前工程未写入制作单/阶段状态，未做自动门禁校验（旧工程兼容放行，请人工核对画面）" });
  } else if (audit.stageGateBlocker) {
    checks.push({ id: "stage_coordinator", label: "前期分镜与美术门禁", status: "blocked", detail: audit.stageGateBlocker, repairStage: "cast" });
  } else if (audit.stageGatePassed !== true) {
    checks.push({ id: "stage_coordinator", label: "前期分镜与美术门禁", status: "not_evaluated", detail: "未取得完整的分镜和美术审核结果。" });
  } else {
    checks.push({ id: "stage_coordinator", label: "前期分镜与美术门禁", status: "passed", detail: "动态故事板与核心定妆门禁均已通过" });
  }

  // 4. Continuity & staging directives
  if (input.kind === "speech" || input.isPortrait) {
    checks.push({ id: "continuity_chain", label: "连戏场记与轴线", status: "not_evaluated", detail: "本任务类型不注入画面连戏指令" });
  } else if (audit?.hasSceneContinuity || input.continuityDirectives.length > 0) {
    checks.push({
      id: "continuity_chain",
      label: "连戏场记与轴线",
      status: "passed",
      detail: `已生效（${input.continuityDirectives.length} 条连戏/走位约束${audit?.hasSceneContinuity ? " + 场记状态" : ""}）`,
    });
  } else {
    checks.push({ id: "continuity_chain", label: "连戏场记与轴线", status: "not_evaluated", detail: "尚未填写连戏场记或 3D 走位，未做自动越轴/道具连戏校验" });
  }

  // 4b. First-last bridging physical feasibility (anti-crossfade pre-check)
  if (input.kind === "video" && input.firstLastFeasibility?.applicable) {
    const fl = input.firstLastFeasibility;
    checks.push({
      id: "first_last_feasibility",
      label: "首尾帧物理连续性",
      status: fl.risk === "low" ? "passed" : "warning",
      detail: fl.summary,
      ...(fl.risk !== "low" ? { repairStage: "storyboard" as const } : {}),
    });
  }

  // 5. Visual spec & story facts
  if (input.kind === "speech" || input.isPortrait) {
    checks.push({ id: "visual_spec_facts", label: "视觉规范与故事事实", status: "not_evaluated", detail: "不适用于当前任务类型" });
  } else if (input.blockingReason && /视觉规范/.test(input.blockingReason)) {
    checks.push({ id: "visual_spec_facts", label: "视觉规范与故事事实", status: "blocked", detail: input.blockingReason, repairStage: "cast" });
  } else if (input.storyFactMessage) {
    checks.push({ id: "visual_spec_facts", label: "视觉规范与故事事实", status: "warning", detail: input.storyFactMessage });
  } else if (input.hasVisualSpec && input.storyFactBound) {
    checks.push({ id: "visual_spec_facts", label: "视觉规范与故事事实", status: "passed", detail: "已绑定视觉规范版本与故事事实分支" });
  } else {
    checks.push({
      id: "visual_spec_facts",
      label: "视觉规范与故事事实",
      status: input.hasVisualSpec ? "warning" : "not_evaluated",
      detail: input.storyFactMessage ?? "未绑定故事分支或视觉规范，人物知情与画风版本需人工核对",
    });
  }

  // 6. Provider & model contract
  if (input.flowExportOnly) {
    checks.push({ id: "provider_contract", label: "模型通道与契约", status: "not_evaluated", detail: "仅在本地准备 Flow 转交包，模型和计费请在网页提交前确认。" });
  } else if (input.blockingReason?.includes("首帧关键条件待核")) {
    checks.push({ id: "first_frame_review", label: "首帧关键条件", status: "blocked", detail: input.blockingReason, repairStage: "storyboard" });
    checks.push({ id: "provider_contract", label: "模型通道与契约", status: "not_evaluated", detail: "请先核验当前首帧。" });
  } else if (!input.modelId) {
    checks.push({ id: "provider_contract", label: "模型通道与契约", status: "blocked", detail: "未绑定可用模型路由", repairStage: "model_center" });
  } else if (input.blockingReason && /模型|协议|时长|参考视频|上限|互斥|首帧|API|路由/.test(input.blockingReason)) {
    checks.push({ id: "provider_contract", label: "模型通道与契约", status: "blocked", detail: input.blockingReason, repairStage: "model_center" });
  } else if (input.blockingReason) {
    checks.push({ id: "provider_contract", label: "模型通道与契约", status: "not_evaluated", detail: "已有前置拦截，请修复后重新准备计划。" });
  } else if (input.modelPolicyNotice) {
    checks.push({ id: "provider_contract", label: "模型通道与契约", status: "warning", detail: input.modelPolicyNotice });
  } else {
    checks.push({ id: "provider_contract", label: "模型通道与契约", status: "passed", detail: `已通过模型「${input.modelId}」前置输入契约校验` });
  }

  return checks;
}
