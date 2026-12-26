import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { isSpatialBlockingBakeStale } from "../../shared/spatial-auto-blocking";
import type { Shot } from "../../shared/types/domain";
import { resolveConfinedMediaPath } from "./media-protocol";
import { writeBoundFrame, type BoundFrame } from "./external-pack-frames";

export type ExportedShotSpatialGuide = {
  refVideoRelNote: string | null;
  endFrameRelNote: string | null;
  staleBlockingWarning: string | null;
};

/**
 * Copies only explicitly bound spatial reference media for the selected mode
 * and optional end-frame (`endFrameMediaPath`) into `<packOutputDir>/空间走位参考/` so creators using
 * Google Flow / Jimeng 3D White-Box / Kling Multimodal Web can drag-and-drop the exact 3D camera+blocking MP4.
 */
export function exportShotSpatialGuidesToPack(input: {
  projectDir: string;
  packOutputDir: string;
  shot: Shot;
  endFrame?: BoundFrame;
  shotNumPadded: string;
  safeTitle: string;
}): ExportedShotSpatialGuide {
  const { projectDir, packOutputDir, shot, shotNumPadded, safeTitle } = input;
  let refVideoRelNote: string | null = null;
  let endFrameRelNote: string | null = null;

  // A local bake is not an instruction to include it in a handoff.
  const refVideoRel = shot.videoGenMode === "multimodal_ref" ? shot.referenceVideoPath : null;
  if (shot.videoGenMode === "first_last" && !shot.endFrameMediaPath)
    throw new Error("缺少已指定的目标尾帧，未降级为首帧包。");
  if (refVideoRel) {
    const srcAbs = resolveConfinedMediaPath(projectDir, refVideoRel);
    if (srcAbs && existsSync(srcAbs)) {
      const spatialDir = path.join(packOutputDir, "空间走位参考");
      mkdirSync(spatialDir, { recursive: true });
      const ext = path.extname(srcAbs).toLowerCase() || ".mp4";
      const fileName = `${shotNumPadded}_${safeTitle}_3D空间参考${ext}`;
      copyFileSync(srcAbs, path.join(spatialDir, fileName));
      refVideoRelNote = `空间走位参考/${fileName}`;
    }
  }

  if (shot.videoGenMode === "first_last" && shot.endFrameMediaPath) {
    if (!input.endFrame || input.endFrame.mediaPath !== shot.endFrameMediaPath)
      throw new Error("尾帧与本镜预检记录不一致，请重新打包。");
    const spatialDir = path.join(packOutputDir, "空间走位参考");
    mkdirSync(spatialDir, { recursive: true });
    const ext = path.extname(shot.endFrameMediaPath).toLowerCase() || ".png";
    const fileName = `${shotNumPadded}_${safeTitle}_目标尾帧${ext}`;
    writeBoundFrame(projectDir, path.join(spatialDir, fileName), input.endFrame);
    endFrameRelNote = `空间走位参考/${fileName}`;
  }

  if (refVideoRel && !refVideoRelNote || shot.videoGenMode === "first_last" && !endFrameRelNote)
    throw new Error("已指定的尾帧或运动参考不可读，请重新绑定后打包。");
  const staleBlockingWarning = isSpatialBlockingBakeStale(shot.spatialBlocking)
    ? "本镜 3D 走位参数在烘焙后有过改动，建议回分镜页 3D 沙盘点一次「重新烘焙」以同步最新参考视频"
    : null;

  return {
    refVideoRelNote,
    endFrameRelNote,
    staleBlockingWarning,
  };
}
