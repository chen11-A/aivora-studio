import type { ProjectStore } from "../storage/project-store";
import { listStoryFacts } from "../storage/story-facts";
import type { StoryFactSelection } from "../../shared/types/story-facts";
import { storyFactPromptRecord } from "../../shared/story-fact-prompt";

/** Only the entries individually approved in the UI are returned for the model. */
export function resolveAuthorizedStoryContext(projects: ProjectStore, projectId: string, selection: StoryFactSelection): string {
  if (!selection.branch.trim() || !selection.events.length || selection.events.length > 20 || new Set(selection.events.map((item) => item.id)).size !== selection.events.length) throw new Error("事实选择无效，请重新预览。");
  const projection = listStoryFacts(projects, projectId, selection.branch);
  const ws = projects.openProject(projectId);
  const selected = selection.events.map((item) => {
    const event = projection.events.find((candidate) => candidate.id === item.id);
    if (!event || event.stale || event.sourceDigest !== item.sourceDigest) throw new Error("所选事实或来源已变化，请重新预览并确认。");
    return storyFactPromptRecord(event, ws.assets);
  });
  return `\n\n[作者明确选择的故事起始事实：${selection.branch}]\n${JSON.stringify(selected)}\n这些是作者选择的既有记录，须与当前原文及事件顺序核对；缺失、知情和后续变化均不可推断。`;
}

export function prepareAuthorizedStoryContext(projects: ProjectStore, projectId: string, selection?: StoryFactSelection): { text: string; assertCurrent: () => void } {
  const text = selection ? resolveAuthorizedStoryContext(projects, projectId, selection) : "";
  return { text, assertCurrent: () => { if (selection && resolveAuthorizedStoryContext(projects, projectId, selection) !== text) throw new Error("所选事实已变化，请重新预览。"); } };
}
