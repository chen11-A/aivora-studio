import { beforeEach, expect, it, vi } from "vitest";

const client = vi.hoisted(() => ({
  unsplitShot: vi.fn(), splitShotAtTime: vi.fn(), openProject: vi.fn(), updateEpisode: vi.fn(),
}));
vi.mock("../lib/desktop-client", () => ({ getDesktopClient: () => client }));
import { useEditHistoryStore } from "./useEditHistoryStore";
import { flushPendingSaves, isCurrentStudioSession, studioSessionToken, useStudioStore } from "./useStudioStore";
import { ProjectWorkspaceSchema, type ProjectWorkspace } from "@shared/types/domain";

const workspace = ProjectWorkspaceSchema.parse({
  project: { id: "p", name: "草稿", createdAt: "t0", updatedAt: "t1" }, dirPath: "fixture",
  episodes: [{ id: "e", projectId: "p", title: "第一集", orderIndex: 0, scriptText: "old", updatedAt: "t1" }],
  shots: [], scenes: [], assets: [], takes: [], jobs: [],
});

beforeEach(() => {
  vi.resetAllMocks();
  useEditHistoryStore.getState().clear();
  useStudioStore.setState({ workspace: structuredClone(workspace), saveState: "saved", saveError: null });
});

it("拒绝撤销时保留历史和工作区，重试成功才移动历史", async () => {
  useEditHistoryStore.getState().recordShotSplit({ projectId: "p", episodeId: "e", firstShotId: "a", secondShotId: "b", splitOffsetSec: 1, snapshot: {} as never });
  client.unsplitShot.mockResolvedValueOnce({ ok: false, message: "拒绝" }).mockResolvedValueOnce({ ok: true, workspace });
  expect(await useEditHistoryStore.getState().undo()).toBe(false);
  expect(useEditHistoryStore.getState().undoStack).toHaveLength(1);
  expect(useEditHistoryStore.getState().redoStack).toHaveLength(0);
  expect(await useEditHistoryStore.getState().undo()).toBe(true);
  expect(useEditHistoryStore.getState().undoStack).toHaveLength(0);
  expect(useEditHistoryStore.getState().redoStack).toHaveLength(1);
});

it("重读失败时保留失败的草稿与可重试保存", async () => {
  client.updateEpisode.mockRejectedValueOnce(new Error("写入失败")).mockResolvedValueOnce({ id: "e", scriptText: "new" });
  client.openProject.mockRejectedValueOnce(new Error("读取失败"));
  useStudioStore.getState().editEpisodeScript("e", "new");
  expect(await flushPendingSaves()).toBe(false);
  await useStudioStore.getState().discardFailedSaves();
  expect(useStudioStore.getState().workspace?.episodes[0]?.scriptText).toBe("new");
  expect(useStudioStore.getState().saveState).toBe("error");
  expect(await useStudioStore.getState().setStage("editor")).toBe(false);
  expect(await useStudioStore.getState().retryFailedSaves()).toBe(true);
  expect(client.updateEpisode).toHaveBeenCalledTimes(2);
});

it("撤销执行中不重复提交，切换作品后不回填旧工作区", async () => {
  useEditHistoryStore.getState().recordShotSplit({ projectId: "p", episodeId: "e", firstShotId: "a", secondShotId: "b", splitOffsetSec: 1, snapshot: {} as never });
  let finish!: (value: unknown) => void;
  client.unsplitShot.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
  const first = useEditHistoryStore.getState().undo();
  await Promise.resolve();
  expect(await useEditHistoryStore.getState().undo()).toBe(false);
  const other = { ...workspace, project: { ...workspace.project, id: "other" } };
  useStudioStore.setState({ workspace: other });
  finish({ ok: true, workspace });
  expect(await first).toBe(false);
  expect(useStudioStore.getState().workspace?.project.id).toBe("other");
  expect(client.unsplitShot).toHaveBeenCalledTimes(1);
});

it("定位任务切换到镜头所属分集，已移除镜头不改变位置", async () => {
  const ws = { ...workspace, episodes: [{ id: "e1" }, { id: "e2" }], shots: [{ id: "s1", episodeId: "e1" }, { id: "s2", episodeId: "e2" }] } as unknown as ProjectWorkspace;
  useStudioStore.setState({ workspace: ws, activeEpisodeId: "e1", activeShotId: "s1", activeStage: "script" });
  expect(await useStudioStore.getState().jumpToShot("s2")).toBe(true);
  expect(useStudioStore.getState()).toMatchObject({ activeEpisodeId: "e2", activeShotId: "s2", activeStage: "storyboard" });
  expect(await useStudioStore.getState().jumpToShot("missing")).toBe(false);
  expect(useStudioStore.getState()).toMatchObject({ activeEpisodeId: "e2", activeShotId: "s2", activeStage: "storyboard" });
  expect(await useStudioStore.getState().jumpToShot("__script_stale__")).toBe(true);
  expect(useStudioStore.getState().activeStage).toBe("script");
});

it("异步旧作品回写不能替换当前作品", () => {
  const other = { ...workspace, project: { ...workspace.project, id: "other" } };
  useStudioStore.setState({ workspace: other });
  useStudioStore.getState().applyIncomingWorkspace(workspace);
  expect(useStudioStore.getState().workspace?.project.id).toBe("other");
});

it("同一作品重新打开会使旧会话回调失效", async () => {
  client.openProject.mockResolvedValue(structuredClone(workspace));
  await useStudioStore.getState().openProject("p");
  const previous = studioSessionToken();
  await useStudioStore.getState().openProject("p");
  expect(isCurrentStudioSession(previous, "p")).toBe(false);
  expect(isCurrentStudioSession(studioSessionToken(), "p")).toBe(true);
});

it("拆镜撤销回执不覆盖重新打开的同一作品", async () => {
  useEditHistoryStore.getState().recordShotSplit({ projectId: "p", episodeId: "e", firstShotId: "a", secondShotId: "b", splitOffsetSec: 1, snapshot: {} as never });
  let finish!: (value: unknown) => void;
  client.unsplitShot.mockReturnValue(new Promise(resolve => { finish = resolve; }));
  const result = useEditHistoryStore.getState().undo();
  await vi.waitFor(() => expect(client.unsplitShot).toHaveBeenCalledTimes(1));
  client.openProject.mockResolvedValue({ ...workspace, episodes: [{ ...workspace.episodes[0]!, scriptText: "new" }] });
  await useStudioStore.getState().openProject("p");
  finish({ ok: true, workspace });
  expect(await result).toBe(false);
  expect(useStudioStore.getState().workspace?.episodes[0]?.scriptText).toBe("new");
  expect(useEditHistoryStore.getState().redoStack).toHaveLength(0);
});

it("重做拆镜后的下一次撤销使用新片段和新摘要", async () => {
  const history = useEditHistoryStore.getState();
  history.recordShotSplit({ projectId: "p", episodeId: "e", firstShotId: "a", secondShotId: "b", splitOffsetSec: 1, snapshot: {} as never });
  client.unsplitShot.mockResolvedValue({ ok: true, workspace });
  const snapshot = { postSplitDigest: "new-digest" };
  client.splitShotAtTime.mockResolvedValue({ ok: true, workspace, secondShotId: "c", snapshot });
  expect(await history.undo()).toBe(true);
  expect(await history.redo()).toBe(true);
  expect(await history.undo()).toBe(true);
  expect(client.unsplitShot).toHaveBeenLastCalledWith(expect.objectContaining({ secondShotId: "c", snapshot }));
});
