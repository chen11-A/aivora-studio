import { resolvePreviewVisualTake } from "../../shared/media-selection";
import type { ProjectWorkspace } from "../../shared/types/domain";
import { sha256FileSyncChunked } from "../storage/cas-file";
import { resolveConfinedMediaPath } from "./media-protocol";

/**
 * Verifies actual video file bytes on disk against stored `take.mediaSha256` for shots carrying
 * timed audio/overlay events (`actionSfxCues` or `overlayCard`).
 * Stored take IDs alone cannot detect in-place file replacement.
 */
export function timedVisualIntegrityIssues(
  workspace: ProjectWorkspace,
  projectDir: string,
  episodeId: string,
): string[] {
  const issues: string[] = [];
  for (const shot of workspace.shots.filter(
    (item) =>
      item.episodeId === episodeId &&
      ((item.actionSfxCues?.length ?? 0) > 0 || Boolean(item.overlayCard)),
  )) {
    const take = resolvePreviewVisualTake(shot, workspace.takes);
    if (!take || take.kind !== "video") continue;
    const file = resolveConfinedMediaPath(projectDir, take.mediaPath);
    try {
      if (!take.mediaSha256 || !file || sha256FileSyncChunked(file) !== take.mediaSha256) {
        issues.push(
          `「${shot.title}」视频文件与审校版本不一致或缺少摘要，请重新导入并核对时码。`,
        );
      }
    } catch {
      issues.push(`「${shot.title}」视频文件无法校验，请检查素材后核对时码。`);
    }
  }
  return issues;
}
