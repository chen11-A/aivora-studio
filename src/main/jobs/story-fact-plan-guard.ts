import { evaluateStoryFactPlanCheck } from "../storage/story-fact-bindings";
import type { PlanExtension } from "./plan-extension";

/**
 * R53 PlanExtension:
 * - Compares the shot's prop possession & character dialogue knowledge against the bound branch/timepoint projection.
 * - Emits a non-blocking `notice` for unacknowledged conflicts; suppresses notice once the author acknowledges the exception.
 * - NEVER returns `blockingReason`.
 */
export function createStoryFactPlanExtension(): PlanExtension {
  return {
    id: "v33-story-facts-guard",
    afterBuild: (ctx) => {
      if (!ctx.shot || ctx.isPortrait) return null;
      const check = evaluateStoryFactPlanCheck(ctx.projects, ctx.workspace, ctx.shot);
      if (!check.binding) return null;
      return {
        blockingReason: null,
        notice: check.notice,
        extraInputHashParts: {
          storyFactBindingDigest: check.binding.snapshotDigest,
        },
      };
    },
  };
}
