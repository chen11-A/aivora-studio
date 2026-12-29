import { existsSync } from "node:fs";
import type { LockedGenerationInput } from "../../shared/types/jobs";
import { resolveConfinedMediaPath } from "../media/media-protocol";
import { sha256FileSyncChunked } from "../storage/cas-file";

export function hashConfinedFile(projectDir: string, mediaPath: string | null | undefined): string | null {
  if (!mediaPath) return null;
  const absolute = resolveConfinedMediaPath(projectDir, mediaPath);
  if (!absolute || !existsSync(absolute)) return null;
  return sha256FileSyncChunked(absolute);
}

/** Re-read every approved file; unchanged database paths do not prove unchanged bytes. */
export function lockedMediaIntegrityErrors(projectDir: string, locked: LockedGenerationInput): string[] {
  const errors: string[] = [];
  const seen = new Set<string>();
  const check = (mediaPath: string | null | undefined, digest: string | null | undefined, label: string) => {
    if (!mediaPath || !digest) return;
    const key = `${mediaPath}\0${digest}`;
    if (seen.has(key)) return;
    seen.add(key);
    const absolute = resolveConfinedMediaPath(projectDir, mediaPath);
    try {
      if (!absolute || !existsSync(absolute) || sha256FileSyncChunked(absolute) !== digest) errors.push(`${label}文件内容已变化或丢失`);
    } catch { errors.push(`${label}文件无法校验`); }
  };
  check(locked.firstFrameMediaPath, locked.firstFrameMediaSha256, "首帧图");
  check(locked.lastFrameMediaPath, locked.lastFrameMediaSha256, "尾帧图");
  check(locked.referenceVideoMediaPath, locked.referenceVideoMediaSha256, "参考视频");
  check(locked.referenceMediaPath, locked.referenceMediaSha256, "主参考图");
  for (const item of locked.referenceItems ?? []) check(item.mediaPath, item.mediaSha256, `参考「${item.label}」`);
  return errors;
}
