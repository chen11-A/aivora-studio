import type { GenerationPlan } from "../../shared/types/jobs";
import { currentStoryFactBinding } from "../storage/story-fact-bindings";
import type { ProjectStore } from "../storage/project-store";

export function storyFactPlanError(projects: ProjectStore, plan: GenerationPlan): string | null {
  if (plan.kind === "speech" || (plan.kind === "image" && plan.assetId)) return null;
  const current = currentStoryFactBinding(projects, plan.projectId, plan.shotId);
  if (current?.status === "conflict") return current.message;
  if (JSON.stringify(current) !== JSON.stringify(plan.lockedInput.storyFactBinding ?? null)) return "作品事实绑定或来源已变化，请重新预览生成计划。";
  return null;
}
