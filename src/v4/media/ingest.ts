import { createReadStream, createWriteStream } from "node:fs";
import { link, lstat, mkdir, mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { checkAbort, fingerprint, flushFile } from "./process";
import { probeMedia } from "./probe";
import type { ImportedMedia, MediaTools } from "./types";

/** Content-addressed copy of selected regular media; existing sources are never modified. */
export async function importMedia(
  sourcePath: string,
  projectRoot: string,
  tools: MediaTools,
  signal?: AbortSignal,
): Promise<ImportedMedia> {
  checkAbort(signal);
  const source = await realpath(resolve(sourcePath));
  const info = await stat(source);
  if (!info.isFile() || info.size === 0) throw new Error("请选择非空图片或音视频文件");
  const root = await realpath(resolve(projectRoot));
  if (!(await stat(root)).isDirectory()) throw new Error("工程目录无效");
  const media = join(root, "media");
  await mkdir(media, { recursive: true });
  const dir = await lstat(media);
  if (!dir.isDirectory() || dir.isSymbolicLink() || await realpath(media) !== media) {
    throw new Error("素材存储目录必须位于当前工程内");
  }
  const staging = await mkdtemp(join(media, ".import-"));
  try {
    const temporary = join(staging, "source.media");
    await pipeline(createReadStream(source), createWriteStream(temporary, { flags: "wx" }), { signal });
    const { sha256, byteLength } = await fingerprint(temporary, signal);
    const probe = await probeMedia(temporary, tools, signal);
    const relativePath = "media/" + sha256 + ".media";
    const destination = join(media, sha256 + ".media");
    await flushFile(temporary);
    checkAbort(signal);
    try {
      await link(temporary, destination);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const existing = await lstat(destination);
      if (!existing.isFile() || existing.isSymbolicLink() || existing.size !== byteLength ||
          (await fingerprint(destination, signal)).sha256 !== sha256) {
        throw new Error("同哈希素材已存在但其内容无法验证，未覆盖");
      }
    }
    return {
      id: sha256,
      kind: probe.kind,
      name: basename(sourcePath),
      relativePath,
      sha256,
      byteLength,
      durationTick: probe.durationTick,
      probe,
    };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
