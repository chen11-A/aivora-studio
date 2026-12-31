import { statfsSync } from "node:fs";
import { dirname } from "node:path";

export const DEFAULT_MIN_FREE_BYTES = 32 * 1024 * 1024; // 32 MiB minimum safety margin for new writes/renders

export function isDiskSpaceError(error: unknown): boolean {
  return Boolean(
    error &&
    typeof error === "object" &&
    "code" in error &&
    (error as NodeJS.ErrnoException).code === "ENOSPC",
  );
}

/**
 * Checks available disk space on the target directory's filesystem before starting a new write or render.
 * Existing saved assets and read-only inspection remain available even when low disk blocks new writes.
 */
export function assertWritableDiskSpace(targetDirOrFile: string, requiredBytes = DEFAULT_MIN_FREE_BYTES): void {
  const probePaths = [targetDirOrFile, dirname(targetDirOrFile)];
  for (const candidate of probePaths) {
    try {
      const stats = statfsSync(candidate);
      const availableBytes = Number(BigInt(stats.bavail) * BigInt(stats.bsize));
      if (Number.isFinite(availableBytes) && availableBytes >= 0 && availableBytes < requiredBytes) {
        const availMb = (availableBytes / (1024 * 1024)).toFixed(1);
        const reqMb = (requiredBytes / (1024 * 1024)).toFixed(1);
        throw new Error(`磁盘可用空间不足（剩余 ${availMb} MB，至少需要 ${reqMb} MB）：已停止新写入与渲染，已保存工程和素材仍可正常查看。`);
      }
      return;
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("磁盘可用空间不足")) throw error;
    }
  }
}

export function wrapWriteError(error: unknown): Error {
  if (isDiskSpaceError(error)) {
    return new Error("磁盘空间不足（ENOSPC）：本次新写入或渲染已安全中止，既有已保存工程与素材未受影响，仍可查看。");
  }
  return error instanceof Error ? error : new Error(String(error));
}
