import { expect, it, vi } from "vitest";
import { getDesktopClient } from "../../lib/desktop-client";
import { useStudioStore } from "../../store/useStudioStore";
import { FlowReturnButton } from "./FlowReturnButton";

it("requires an explicit Flow button and passes the viewed episode without a file or adoption flag", async () => {
  const client = getDesktopClient();
  const workspace = await client.openDemoProject();
  const shot = workspace.shots[0]!;
  const call = vi.spyOn(client, "importShotTake").mockResolvedValue({ ok: false, message: "已取消关联。" });
  try {
    useStudioStore.setState({ workspace, activeEpisodeId: shot.episodeId, activeShotId: shot.id });
    const button = FlowReturnButton({ shot });
    expect(call).not.toHaveBeenCalled();
    button.props.onClick();
    await vi.waitFor(() => expect(call).toHaveBeenCalledWith({
      projectId: workspace.project.id, shotId: shot.id, kind: "video", sourceFilePath: undefined,
      adoptImmediately: false, flowReturnEpisodeId: shot.episodeId,
    }));
  } finally {
    call.mockRestore();
    useStudioStore.setState({ workspace: null, activeEpisodeId: null, activeShotId: null, toast: null });
  }
});
