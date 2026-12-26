import type { Shot, Take } from "../../shared/types/domain";
import type { UpstreamAdoptedTakeSnapshot } from "../../shared/types/continuity";
import { resolveShotSeamState } from "../../shared/shot-seam-helpers";
import { hashConfinedFile } from "./locked-media-integrity";

/** An upstream note alone is not proof that the selected image came from its adopted cut. */
export function checkTailInput(dir: string, shot: Shot, frame: Take | null, upstream?: UpstreamAdoptedTakeSnapshot | null) {
  if (!frame) return null;
  const seam = resolveShotSeamState(shot)?.upstreamSeam;
  const targetFrameTakeId = (seam as { targetFrameTakeId?: string } | undefined)?.targetFrameTakeId;
  if (frame.id !== targetFrameTakeId && !frame.providerInfo.startsWith("承接上镜尾帧")) return null;
  const reason = "当前首帧与上一镜的采用版本、裁点或画面不一致。请重新抽取上一镜末帧，或另选本镜首帧。";
  if (!seam || !upstream?.sameZone || upstream.relationForbidsTail || upstream.seamStatus !== "aligned" ||
      !upstream.takeId || upstream.shotId !== seam.sourceShotId || upstream.takeId !== seam.sourceTakeId ||
      upstream.takeVersion !== seam.sourceTakeVersion || upstream.trimInSec !== seam.sourceTrimInSec ||
      upstream.trimOutSec !== seam.sourceTrimOutSec || !upstream.mediaSha256 ||
      upstream.mediaSha256 !== seam.sourceTakeSha256 || !frame.mediaSha256) return { reason };
  // Older projects did not persist the selected frame id. Require a fresh extraction
  // if an older frame could be confused with a different extraction from the same take.
  if (targetFrameTakeId !== undefined) {
    if (targetFrameTakeId !== frame.id) {
      return { reason: "无法确认这张首帧来自当前裁点。请重新抽取上一镜末帧，或另选本镜首帧。" };
    }
  } else {
    const expectedTag = `v${seam.sourceTakeVersion} · ${(seam.sourceTrimInSec ?? 0).toFixed(2)}–${(seam.sourceTrimOutSec ?? 0).toFixed(2)}s`;
    if (!frame.providerInfo.includes(expectedTag) || (seam.updatedAt && frame.createdAt !== seam.updatedAt)) {
      return { reason: "无法确认这张首帧来自当前裁点。请重新抽取上一镜末帧，或另选本镜首帧。" };
    }
  }
  try {
    if (hashConfinedFile(dir, frame.mediaPath) !== frame.mediaSha256 ||
        hashConfinedFile(dir, upstream.mediaPath) !== upstream.mediaSha256) return { reason };
  } catch { return { reason }; }
  return { reason: null };
}
