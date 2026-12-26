import { expect, it, vi } from "vitest";
import { ProjectWorkspaceSchema } from "@shared/types/domain";

const client = vi.hoisted(() => ({ openProject: vi.fn(), recoverUnknownJob: vi.fn(), prepareGenerationPlan: vi.fn(), confirmAndRunJob: vi.fn() }));
vi.mock("../lib/desktop-client", () => ({ getDesktopClient: () => client }));
import { useStudioStore } from "./useStudioStore";
import { useAiGenerationStore } from "./useAiGenerationStore";

function fixture(id: string, scriptText = "") {
  return ProjectWorkspaceSchema.parse({
    project: { id, name: id, createdAt: "t0", updatedAt: "t1" }, dirPath: id,
    episodes: [{ id: "e", projectId: id, orderIndex: 0, title: "第一集", scriptText, updatedAt: "t1" }],
    scenes: [{ id: "scene", episodeId: "e", title: "场次", orderIndex: 0 }],
    shots: [{ id: "s", episodeId: "e", sceneId: "scene", orderIndex: 0, title: "镜头", updatedAt: "t1" }],
    assets: [], takes: [], jobs: [],
  });
}

it("任务恢复返回时即使作品 ID 相同，已重开的新会话也不会被旧回调覆盖", async () => {
  client.openProject.mockResolvedValueOnce(fixture("p", "原稿")).mockResolvedValueOnce(fixture("p", "新会话"));
  await useStudioStore.getState().openProject("p");
  let resolve!: (value: unknown) => void;
  client.recoverUnknownJob.mockReturnValueOnce(new Promise((done) => { resolve = done; }));
  const pending = useAiGenerationStore.getState().recoverJob("job");
  await useStudioStore.getState().openProject("p");
  resolve({ ok: true, message: "已恢复" });
  await pending;
  expect(useStudioStore.getState().workspace?.episodes[0]?.scriptText).toBe("新会话");
  expect(client.openProject).toHaveBeenCalledTimes(2);
});

it("切换作品后旧规划不会回填，更不会发送旧作品请求", async () => {
  client.openProject.mockReset().mockResolvedValueOnce(fixture("a")).mockResolvedValueOnce(fixture("b"));
  client.prepareGenerationPlan.mockReset(); client.confirmAndRunJob.mockReset();
  await useStudioStore.getState().openProject("a");
  let finish!: (value: unknown) => void;
  client.prepareGenerationPlan.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  const pending = useAiGenerationStore.getState().openGenerationConfirm("s", "image");
  await vi.waitFor(() => expect(client.prepareGenerationPlan).toHaveBeenCalled());
  await useStudioStore.getState().openProject("b");
  finish({ projectId: "a", canRun: true, shotTitle: "旧镜" });
  await pending;
  expect(useAiGenerationStore.getState().pendingPlan).toBeNull();
  await useAiGenerationStore.getState().confirmRunPendingPlan();
  expect(client.confirmAndRunJob).not.toHaveBeenCalled();
});
