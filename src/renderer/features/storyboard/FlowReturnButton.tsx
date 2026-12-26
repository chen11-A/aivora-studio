import type { Shot } from "@shared/types/domain";
import { useStudioStore } from "../../store/useStudioStore";

export function FlowReturnButton({ shot }: { shot: Shot }) {
  return (
    <button type="button" data-testid="link-flow-return"
      title="选择本镜导出的 manifest.json 和下载的视频，核对后只加入候选"
      className="aivora-pressable text-[11px] text-[var(--text-secondary)] hover:underline"
      onClick={() => void useStudioStore.getState().importShotTake(shot.id, "video", undefined, false, shot.episodeId)}>
      关联 Flow 回片
    </button>
  );
}
