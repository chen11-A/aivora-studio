import { storyFactPromptRecord } from "../../shared/story-fact-prompt";
import type { StoryFactSelection } from "../../shared/types/story-facts";
import type { ProjectStore } from "../storage/project-store";
import { listStoryFacts } from "../storage/story-facts";
import { currentStoryFactBinding } from "../storage/story-fact-bindings";

/**
 * Only the non-stale entries individually selected by the author are formatted for model context.
 */
export function resolveAuthorizedStoryContext(
  projects: ProjectStore,
  projectId: string,
  selection: StoryFactSelection,
  requireConfirmed = false,
): string {
  if (
    !selection.branch.trim() ||
    !selection.events.length ||
    selection.events.length > 20 ||
    new Set(selection.events.map((item) => item.id)).size !== selection.events.length
  ) {
    throw new Error("故事事实选择无效，请重新预览。");
  }
  const ws = projects.openProject(projectId);
  if (selection.shotId !== undefined && !ws.shots.some(shot => shot.id === selection.shotId)) {
    throw new Error("所选镜头已变化，请重新预览。");
  }
  const bound = selection.shotId ? currentStoryFactBinding(projects, projectId, selection.shotId, ws) : null;
  const beforeOrder = selection.beforeOrder ?? bound?.beforeOrder ?? null;
  if (bound && (bound.branch !== selection.branch.trim() ||
      (beforeOrder !== null && beforeOrder > bound.beforeOrder))) {
    throw new Error("所选故事事实超出镜头绑定的分支或时间点，请重新预览。");
  }
  const projection = listStoryFacts(projects, projectId, selection.branch, { beforeOrder, workspace: ws });
  const selected = selection.events.map((item) => {
    const event = projection.events.find((candidate) => candidate.id === item.id);
    if (!event || event.stale || event.sourceDigest !== item.sourceDigest ||
        (requireConfirmed && event.event.basis !== "confirmed" && event.event.basis !== "adopted")) {
      throw new Error("所选故事事实未明确确认、已撤回或出处已变化，请重新确认。");
    }
    return storyFactPromptRecord(event, ws.assets);
  });
  return `\n\n[作者明确选择的故事事实：分支 ${selection.branch}]\n${JSON.stringify(selected)}\n以上均为作者勾选的已追溯记录（谎言不成立知情、闪回不改当前持有），请与当前原文核对，未选事实不可臆测。`;
}

export function prepareAuthorizedStoryContext(
  projects: ProjectStore,
  projectId: string,
  selection?: StoryFactSelection,
  requireConfirmed = false,
): { text: string; assertCurrent: () => void } {
  const text = selection ? resolveAuthorizedStoryContext(projects, projectId, selection, requireConfirmed) : "";
  return {
    text,
    assertCurrent: () => {
      if (selection && resolveAuthorizedStoryContext(projects, projectId, selection, requireConfirmed) !== text) {
        throw new Error("所选故事事实已变化，请重新预览。");
      }
    },
  };
}
