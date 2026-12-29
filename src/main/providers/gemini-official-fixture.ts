import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSecretVault } from "../auth/secret-vault";
import { probeFfmpegStatus, runMediaBinary } from "../media/ffmpeg-locator";

export function createGeminiFixture() {
  const tempDirs: string[] = [];

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  const mockVault = createSecretVault({
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => "dpapi",
    encryptString: (plain) => Buffer.from(plain, "utf8"),
    decryptString: (buf) => buf.toString("utf8"),
  });

  const closeBeforeCleanup: Array<() => void> = [];
  function cleanup() {
    while (closeBeforeCleanup.length) closeBeforeCleanup.pop()!();
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  }
  return { makeTempDir, mockVault, closeBeforeCleanup, cleanup };
}

export async function makeRealMp4Bytes(dir: string): Promise<Buffer> {
  const ff = await probeFfmpegStatus();
  if (ff.available && ff.ffmpegPath) {
    const out = join(dir, "gemini-sample.mp4");
    await runMediaBinary(ff.ffmpegPath, [
      "-y",
      "-f",
      "lavfi",
      "-i",
      "color=c=0x0f172a:s=160x90:d=1:r=16",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-movflags",
      "+faststart",
      out,
    ]);
    return readFileSync(out);
  }
  return Buffer.concat([Buffer.from("00000018667479706d703432", "hex"), Buffer.alloc(2048, 0x22)]);
}
