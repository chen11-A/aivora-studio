import { isAudioMediaPath, isImageMediaPath, isSvgPlaceholderPath, isVideoMediaPath } from "../../shared/media-selection";
import type { Asset, Take } from "../../shared/types/domain";
import { resolveConfinedMediaPath } from "../media/media-protocol";
import { inspectFileFull, isSafeFileSegment, stillAtPath } from "./asset-cleanup-fs";

// Old records may refer to deleted, damaged, or external files. Fail closed for
// confirmation but keep the record readable so the author can release its lock.
function readAssetHash(dir: string, relative: string): string | null {
  if (!relative.startsWith("assets/") || /[?#]/.test(relative) ||
      !relative.split("/").every(isSafeFileSegment)) return null;
  try {
    const file = resolveConfinedMediaPath(dir, relative);
    if (!file) return null;
    const inspected = inspectFileFull(file, true);
    if (!inspected?.size || resolveConfinedMediaPath(dir, relative) !== file ||
        !stillAtPath(file, inspected.fileIdentity)) return null;
    return inspected.sha256;
  } catch {
    return null;
  }
}

// Never retain hashes across reads or reuse an earlier renderer observation on save.
export function decisionMedia(dir: string) {
  const cache = new Map<string, string | null>();
  function read(path: string) {
    if (!cache.has(path)) cache.set(path, readAssetHash(dir, path));
    return cache.get(path) ?? null;
  }

  function voice(actor: Asset) {
    const path = actor.voiceProfile?.refAudioPath;
    const fields = [actor.voiceId, actor.voiceProfile];
    if (path == null) return { body: fields, sha: null, invalid: false };
    const sha = isAudioMediaPath(path) ? read(path) : null;
    return { body: [...fields, sha], sha, invalid: !sha };
  }

  function sample(visual: Take | null | undefined) {
    if (!visual?.mediaSha256 || isSvgPlaceholderPath(visual.mediaPath) ||
        !(visual.kind === "video" ? isVideoMediaPath(visual.mediaPath) : isImageMediaPath(visual.mediaPath))) {
      return { sha: null, blocked: "请先选择有已采用实图或视频的镜头。" };
    }
    const sha = read(visual.mediaPath);
    return { sha, blocked: !sha || sha !== visual.mediaSha256.toLowerCase()
      ? "样片文件无法核验或内容已更换，请重新导入并选择。" : undefined };
  }

  return { voice, sample, read };
}
