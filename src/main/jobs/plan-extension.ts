import type { ProjectWorkspace, Shot } from "../../shared/types/domain";
import type {
  GenerationPlan,
  ImageTargetRole,
  LockedReferenceMediaItem,
  LockedGenerationInput,
} from "../../shared/types/jobs";
import type { ProjectStore } from "../storage/project-store";
import type { VideoQualityTier } from "./animatic-timing";

export interface PlanBuildContext {
  visualSpecs?: readonly import("../../shared/types/visual-spec").VisualSpecVersion[];
  projects: ProjectStore;
  workspace: ProjectWorkspace;
  shot: Shot | null;
  kind: "image" | "video" | "speech";
  targetRole?: ImageTargetRole;
  isPortrait: boolean;
  isEndFrameImage: boolean;
  protocol: string;
  modelId: string;
  qualityTier?: VideoQualityTier;
  promptPreview: string;
  sentReferenceItems: LockedReferenceMediaItem[];
}

type InputHashParts = Record<string, unknown> & Pick<LockedGenerationInput, "speechTurns">;

export interface PlanExtensionBuildResult {
  blockingReason?: string | null;
  promptSuffix?: string;
  notice?: string | null;
  extraInputHashParts?: InputHashParts;
}

export interface PlanDriftContext {
  workspace: ProjectWorkspace;
  plan: GenerationPlan;
  shot: Shot | null;
}

export interface PlanExtension {
  id: string;
  beforeBuild?: (
    ctx: Omit<PlanBuildContext, "promptPreview" | "sentReferenceItems">,
  ) => PlanExtensionBuildResult | null | undefined;
  afterBuild?: (ctx: PlanBuildContext) => PlanExtensionBuildResult | null | undefined;
  detectDrift?: (ctx: PlanDriftContext) => string[];
}

export function runPlanExtensionsBeforeBuild(
  extensions: ReadonlyArray<PlanExtension> | undefined,
  ctx: Omit<PlanBuildContext, "promptPreview" | "sentReferenceItems">,
): { blockingReason: string | null; notices: string[]; extraInputHashParts: InputHashParts } {
  let blockingReason: string | null = null;
  const notices: string[] = [];
  const extraInputHashParts: InputHashParts = {};
  if (!extensions || extensions.length === 0) {
    return { blockingReason, notices, extraInputHashParts };
  }
  for (const ext of extensions) {
    const res = ext.beforeBuild?.(ctx);
    if (!res) continue;
    if (res.blockingReason && !blockingReason) blockingReason = res.blockingReason;
    if (res.notice) notices.push(res.notice);
    if (res.extraInputHashParts) Object.assign(extraInputHashParts, res.extraInputHashParts);
  }
  return { blockingReason, notices, extraInputHashParts };
}

export function runPlanExtensionsAfterBuild(
  extensions: ReadonlyArray<PlanExtension> | undefined,
  ctx: PlanBuildContext,
): {
  blockingReason: string | null;
  promptSuffix: string;
  notices: string[];
  extraInputHashParts: InputHashParts;
} {
  let blockingReason: string | null = null;
  let promptSuffix = "";
  const notices: string[] = [];
  const extraInputHashParts: InputHashParts = {};
  if (!extensions || extensions.length === 0) {
    return { blockingReason, promptSuffix, notices, extraInputHashParts };
  }
  for (const ext of extensions) {
    const res = ext.afterBuild?.({
      ...ctx,
      promptPreview: `${ctx.promptPreview}${promptSuffix}`,
    });
    if (!res) continue;
    if (res.blockingReason && !blockingReason) blockingReason = res.blockingReason;
    if (res.promptSuffix) promptSuffix += res.promptSuffix;
    if (res.notice) notices.push(res.notice);
    if (res.extraInputHashParts) Object.assign(extraInputHashParts, res.extraInputHashParts);
  }
  return { blockingReason, promptSuffix, notices, extraInputHashParts };
}

export function runPlanExtensionsDrift(
  extensions: ReadonlyArray<PlanExtension> | undefined,
  ctx: PlanDriftContext,
): string[] {
  if (!extensions || extensions.length === 0) return [];
  const reasons: string[] = [];
  for (const ext of extensions) {
    const extra = ext.detectDrift?.(ctx);
    if (extra && extra.length > 0) reasons.push(...extra);
  }
  return reasons;
}
