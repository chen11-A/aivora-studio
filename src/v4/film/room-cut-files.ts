import { resolveManagedMedia } from "../core/media";
import { fileDigest, verifyVfrProvenance } from "../core/provenance";
import type { ProjectContent } from "../core/types";
import type { TimelineDocument } from "../timeline";
import type { RoomCutCommand } from "./room-cut";

/** Recheck committed and redone picture/sound, including the prior clip at the seam. */
export function verifyRoomCutFiles<T>(projectDir: string, content: ProjectContent<T>, command: RoomCutCommand) {
  const ids = new Set<string>();
  const timeline = content.timeline as unknown as TimelineDocument;
  for (const track of timeline.tracks) {
    for (const clip of track.clips) {
      ids.add(clip.assetId);
      if (clip.lockedSource) ids.add(clip.lockedSource.assetId);
    }
  }
  for (const choice of command.choices) {
    const take = content.production.takes.find(t => t.id === choice.takeId);
    if (!take || !ids.has(take.assetId) || !content.assets.some(a => a.id === take.assetId && a.sha256 === choice.sha256))
      throw Error("试剪候选来源不符。");
  }
  for (const id of ids) {
    const asset = content.assets.find(a => a.id === id);
    if (!asset) throw Error("试剪素材已缺失。");
    const file = fileDigest(resolveManagedMedia(projectDir, asset));
    if (file.sha256 !== asset.sha256 || file.byteLength !== asset.byteLength) throw Error("试剪素材内容已变更。");
    verifyVfrProvenance(projectDir, asset);
  }
}
