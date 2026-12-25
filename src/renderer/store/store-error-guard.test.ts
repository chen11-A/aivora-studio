import { afterEach, describe, expect, it, vi } from "vitest";
import { getDesktopClient } from "../lib/desktop-client";
import { useStudioStore } from "./useStudioStore";

afterEach(() => {
  vi.restoreAllMocks();
  useStudioStore.setState({ workspace: null, activeEpisodeId: null, activeShotId: null, toast: null });
});

describe("useStudioStore guarded IPC actions", () => {
  it.each(["video", "image", "speech"] as const)("imports %s as candidate unless adoption is explicit", async (kind) => {
    const client = getDesktopClient(), demo = await client.openDemoProject(), shotId = demo.shots[0]!.id;
    useStudioStore.setState({ workspace: demo, activeEpisodeId: demo.episodes[0]!.id, activeShotId: shotId });
    const call = vi.spyOn(client, "importShotTake").mockResolvedValue({ ok: true, workspace: demo, message: "ok" });
    await useStudioStore.getState().importShotTake(shotId, kind, "fixture");
    expect(call).toHaveBeenLastCalledWith(expect.objectContaining({ kind, adoptImmediately: false }));
    await useStudioStore.getState().importShotTake(shotId, kind, "fixture", true);
    expect(call).toHaveBeenLastCalledWith(expect.objectContaining({ kind, adoptImmediately: true }));
  });
  it("uses the installed app version returned by the desktop bridge", async () => {
    const client = getDesktopClient();
    const previewInfo = await client.getAppInfo();
    expect(previewInfo.version).toBe("");
    vi.spyOn(client, "getAppInfo").mockResolvedValueOnce({ ...previewInfo, version: "2.8.7" });

    await useStudioStore.getState().bootstrap();
    expect(useStudioStore.getState().appVersion).toBe("2.8.7");
    await useStudioStore.getState().bootstrap();
    expect(useStudioStore.getState().appVersion).toBe("");
  });

  it("catches rejected importShotTake and deleteShot IPC calls and surfaces clean Chinese error toasts without unhandled rejections", async () => {
    const client = getDesktopClient();
    const demo = await client.openDemoProject();
    useStudioStore.setState({
      workspace: demo,
      activeEpisodeId: demo.episodes[0]!.id,
      activeShotId: demo.shots[0]!.id,
      toast: null,
    });

    vi.spyOn(client, "importShotTake").mockRejectedValueOnce(
      new Error("Error invoking remote method 'aivora:takes:import-file': Error: 不支持的素材文件格式：.wav"),
    );
    await expect(
      useStudioStore.getState().importShotTake(demo.shots[0]!.id, "video", "/tmp/voice.wav"),
    ).resolves.toBeUndefined();
    expect(useStudioStore.getState().toast).toContain("不支持的素材文件格式：.wav");

    vi.spyOn(client, "deleteShot").mockRejectedValueOnce(
      new Error("Error invoking remote method 'aivora:shots:delete': Error: 当前分集至少需保留 1 个镜头"),
    );
    await expect(
      useStudioStore.getState().deleteShot(demo.shots[0]!.id),
    ).resolves.toBeUndefined();
    expect(useStudioStore.getState().toast).toContain("当前分集至少需保留 1 个镜头");
  });
});
