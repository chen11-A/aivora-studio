import type { PlanExtension } from "./plan-extension";
import { createStoryFactPlanExtension } from "./story-fact-plan-guard";
import {
  createVisualSpecPlanExtension,
  getEffectiveVisualSpecDigest,
  resolveEffectiveVisualSpec,
} from "./visual-spec-plan-extension";

export { getEffectiveVisualSpecDigest, resolveEffectiveVisualSpec };

/** v3.3 Story area PlanExtensions, mounted by default in GenerationJobQueue.resolveExtensions(). */
export function createV33StoryPlanExtensions(): PlanExtension[] {
  return [createVisualSpecPlanExtension(), createStoryFactPlanExtension()];
}
