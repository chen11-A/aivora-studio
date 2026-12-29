import type { ProjectWorkspace } from "../../shared/types/domain";

/** The template is never exposed as a project. Internal IDs are scoped by project. */
export function createPreviewPractice(template: ProjectWorkspace, workspaces: Map<string, ProjectWorkspace>) {
  const id = "prj_" + crypto.randomUUID().replaceAll("-", "").slice(0, 12);
  if (workspaces.has(id)) throw new Error("练习副本编号重复，请重试。");
  const copy = structuredClone(template);
  const now = new Date().toISOString();
  copy.project = { ...copy.project, id, name: "晚照书店 · 练习副本", createdAt: now, updatedAt: now };
  copy.dirPath = "我的作品/" + copy.project.name + "-" + id;
  copy.episodes = copy.episodes.map(item => ({ ...item, projectId: id }));
  copy.assets = copy.assets.map(item => ({ ...item, projectId: id }));
  workspaces.set(id, copy);
  return structuredClone(copy);
}
