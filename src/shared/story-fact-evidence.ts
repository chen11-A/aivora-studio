import { isSvgPlaceholderPath, resolveActiveVisualTake } from "./media-selection";
import type { ProjectWorkspace } from "./types/domain";
import type { StoryFactEventPayload } from "./types/story-facts";

/** The same visible cut must be selected at form entry, submission, and subsequent projection. */
export function storyVisualSource(ws: ProjectWorkspace, shotId: string | null) {
  const shot = ws.shots.find(item => item.id === shotId);
  if (!shot) return null;
  const take = resolveActiveVisualTake(shot, ws.takes);
  if (!take || !take.mediaSha256 || isSvgPlaceholderPath(take.mediaPath) ||
      take.id !== (shot.selectedVideoTakeId || shot.selectedImageTakeId)) return null;
  return {
    take,
    proof: {
      sourceTakeId: take.id, sourceTakeSha256: take.mediaSha256,
      sourceWindow: JSON.stringify([shot.trimInSec, shot.trimOutSec, shot.playbackRate ?? 1, shot.durationSec]),
    },
  };
}

export function factBasisName(basis: StoryFactEventPayload["basis"]) {
  switch (basis) {
    case "inference": return "作者推断 · 仅本地备忘";
    case "adopted": return "已采用画面";
    case "confirmed": return "作者确认的文本或设定";
    default: return "旧文字记录 · 来源类型未标明";
  }
}
