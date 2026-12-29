import { createHash } from "node:crypto";
import { constants, copyFileSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { resolveEffectiveVariantChain } from "../../shared/asset-variant-tree";
import { resolveConfirmedFirstFrameTake } from "../../shared/media-selection";
import type { ProjectWorkspace, Shot } from "../../shared/types/domain";
import type { LockedReferenceMediaItem } from "../../shared/types/jobs";
import { detectRasterImageMime } from "../providers/model-registry";
import { resolveActiveAssetVariant } from "../providers/ref-image-injector";
import { resolveConfinedMediaPath } from "./media-protocol";

export type BoundFrame = { mediaPath: string; sha: string; label: "首帧" | "尾帧" };
export type BoundFramePair = { first: BoundFrame; last: BoundFrame };

// Use the very bytes checked, even if another process replaces the path during the copy.
function readBoundFrame(dir: string, frame: BoundFrame) {
  const file = resolveConfinedMediaPath(dir, frame.mediaPath);
  if (!file) throw new Error(frame.label + "文件丢失或不可访问，请重新导入并确认。");
  let bytes: Buffer;
  try { bytes = readFileSync(file); }
  catch { throw new Error(frame.label + "文件读取失败，请核对素材。"); }
  if (!detectRasterImageMime(bytes)) throw new Error(frame.label + "不是可用参考图，请选用 PNG、JPEG 或 WebP。");
  if (createHash("sha256").update(bytes).digest("hex") !== frame.sha)
    throw new Error(frame.label + "文件内容已变化，请重新导入并确认。");
  return bytes;
}

export function writeBoundFrame(dir: string, target: string, frame: BoundFrame) {
  writeFileSync(target, readBoundFrame(dir, frame), { flag: "wx" });
}

export function exportPackFirstFrame(
  ws: ProjectWorkspace, shot: Shot, dir: string, framesDir: string, stem: string, pair?: BoundFramePair,
): string | null {
  if (shot.videoGenMode === "first_last" && !pair) throw new Error("本镜尚未核对首尾帧，请重新打包。");
  const take = pair?.first ?? resolveConfirmedFirstFrameTake(shot, ws.takes);
  if (!take) return null;
  const name = stem + (path.extname(take.mediaPath).toLowerCase() || ".png");
  const target = path.join(framesDir, name);
  if (pair) writeBoundFrame(dir, target, pair.first);
  else {
    const source = resolveConfinedMediaPath(dir, take.mediaPath);
    if (!source) return null;
    copyFileSync(source, target, constants.COPYFILE_EXCL);
  }
  return "首帧图/" + name;
}

/** Preflight the entire episode before creating a directory. Hold only the bindings, not a film's worth of images. */
export function prepareExternalPair(
  ws: ProjectWorkspace, shot: Shot, dir: string, references: LockedReferenceMediaItem[], rejected: ReadonlySet<string>,
): BoundFramePair | string {
  const first = resolveConfirmedFirstFrameTake(shot, ws.takes);
  if (!first) return "首尾帧桥接缺少确认首图，请先补齐。";
  if (first.rejected) return "所选首帧已拒绝，请重新选择。";
  if (!first.mediaSha256) return "首帧缺少采用时的摘要，请重新导入并确认。";
  const last = shot.endFrameMediaPath;
  if (!last) return "缺少已指定的目标尾帧，未降级为首帧包。";
  if (last === first.mediaPath) return "首尾帧不能共用同一文件，请分别确认。";
  const candidates = ws.endFrameCandidates?.filter(c =>
    c.shotId === shot.id && c.episodeId === shot.episodeId && c.mediaPath === last);
  if (candidates?.length !== 1 || !candidates[0]?.mediaSha256)
    return "未找到本镜唯一的尾帧来源摘要，请重新导入并选作尾帧。";
  const pair: BoundFramePair = {
    first: { label: "首帧", mediaPath: first.mediaPath, sha: first.mediaSha256.toLowerCase() },
    last: { label: "尾帧", mediaPath: last, sha: candidates[0].mediaSha256.toLowerCase() },
  };
  for (const frame of [pair.first, pair.last]) {
    if (rejected.has(frame.sha)) return frame.label + "包含已拒绝的内容，请重新选择。";
    try { readBoundFrame(dir, frame); }
    catch (error) { return error instanceof Error ? error.message : frame.label + "无法核对。"; }
  }
  if (references.some(item => rejected.has(item.mediaSha256.toLowerCase())))
    return "参考素材包含已拒绝的内容，请重新选择。";
  for (const id of shot.requiredRefAssetIds ?? []) {
    const asset = ws.assets.find(a => a.id === id);
    const item = references.find(ref => ref.assetId === id);
    if (!asset || !item) return "必需参考未进入本镜输入，请核对镜头绑定和参考图。";
    const variant = resolveActiveAssetVariant(shot, asset);
    if (shot.assetVariantMap?.[id] && !variant)
      return "必需参考「" + asset.name + "」的指定版本已丢失，请重新选择。";
    const chain = resolveEffectiveVariantChain(asset, variant?.id);
    const bound = chain?.chain.slice().reverse().find(v => v.mediaPath && v.locked !== false) ?? asset;
    if (item.mediaPath !== bound.mediaPath || item.mediaSha256 !== bound.mediaSha256?.toLowerCase())
      return "必需参考「" + asset.name + "」的版本或文件内容无法核对，请重新锁定参考。";
  }
  return pair;
}
