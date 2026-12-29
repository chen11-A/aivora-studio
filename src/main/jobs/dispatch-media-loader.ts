import { isKlingV3OrLater } from "../providers/kling-adapter";
import { createHash } from "node:crypto";
import { closeSync, existsSync, fstatSync, openSync, readFileSync } from "node:fs";
import path from "node:path";
import type { LockedGenerationInput } from "../../shared/types/jobs";
import { resolveConfinedMediaPath } from "../media/media-protocol";
import { prepareReferenceImageBytes } from "./reference-image-bytes";
import { sha256FileSyncChunked } from "../storage/cas-file";

const MAX_REF_VIDEO_BYTES = 25 * 1024 * 1024;

export async function loadSingleReferenceImage(
  projectDir: string,
  mediaPath: string,
  expectedSha256: string | null,
  options?: { prepareBytes?: typeof prepareReferenceImageBytes },
): Promise<{ base64: string; mime: "image/png" | "image/jpeg" | "image/webp"; compressed: boolean }> {
  const absPath = resolveConfinedMediaPath(projectDir, mediaPath);
  if (!absPath || !existsSync(absPath)) {
    throw new Error(
      "已确认的首帧或参考图文件已不存在，已拦截发送以避免降级为无参考图扣费，请重新确认后再生成。",
    );
  }
  if (!expectedSha256) throw new Error("参考图缺少确认时的内容摘要，请重新预览并确认。");
  const fd = openSync(absPath, "r"); let bytes: Buffer;
  try {
    const size = fstatSync(fd).size;
    if (size > 256 * 1024 * 1024) throw new Error("参考图超过 256 MiB 的安全读取上限。");
    bytes = readFileSync(fd);
  } finally { closeSync(fd); }
  if (createHash("sha256").update(bytes).digest("hex") !== expectedSha256) throw new Error("已确认的首帧或参考图文件内容已变化，已拦截发送，请重新确认后再生成。");
  const prepared = await (options?.prepareBytes ?? prepareReferenceImageBytes)(bytes);
  const current = resolveConfinedMediaPath(projectDir, mediaPath);
  if (!current || !existsSync(current) || sha256FileSyncChunked(current) !== expectedSha256) throw new Error("参考图在准备发送期间变化，已拦截发送，请重新确认。");
  return prepared;
}

export async function loadLockedReferenceImage(
  projectDir: string,
  locked: LockedGenerationInput,
): Promise<{ base64: string; mime: "image/png" | "image/jpeg" | "image/webp"; compressed: boolean } | null> {
  if (!locked.referenceMediaPath) return null;
  return loadSingleReferenceImage(projectDir, locked.referenceMediaPath, locked.referenceMediaSha256);
}

export async function loadLockedLastFrameImage(
  projectDir: string,
  locked: LockedGenerationInput,
): Promise<{ base64: string; mime: "image/png" | "image/jpeg" | "image/webp"; compressed: boolean } | null> {
  if (!locked.lastFrameMediaPath) return null;
  return loadSingleReferenceImage(
    projectDir,
    locked.lastFrameMediaPath,
    locked.lastFrameMediaSha256 ?? null,
  );
}

export async function loadLockedReferenceImages(
  projectDir: string,
  locked: LockedGenerationInput,
  options?: { excludeRoles?: ReadonlyArray<string> },
): Promise<Array<{ base64: string; mime: "image/png" | "image/jpeg" | "image/webp"; label: string; role: string }>> {
  const exclude = new Set(options?.excludeRoles ?? []);
  const items = (locked.referenceItems ?? []).filter((it) => !exclude.has(it.role));
  if (items.length === 0) {
    if (exclude.has("first_frame")) return [];
    const single = await loadLockedReferenceImage(projectDir, locked);
    return single ? [{ base64: single.base64, mime: single.mime, label: "reference", role: "first_frame" }] : [];
  }
  const out: Array<{ base64: string; mime: "image/png" | "image/jpeg" | "image/webp"; label: string; role: string }> = [];
  for (const item of items) {
    const loaded = await loadSingleReferenceImage(projectDir, item.mediaPath, item.mediaSha256);
    out.push({ base64: loaded.base64, mime: loaded.mime, label: item.label, role: item.role });
  }
  return out;
}

export async function loadKlingInputs(projectDir: string, locked: LockedGenerationInput, modelId: string) {
  if (locked.videoGenMode === "multimodal_ref") {
    if (!isKlingV3OrLater(modelId) || locked.referenceVideoMediaPath || (locked.referenceItems?.length ?? 0) > 4) {
      throw new Error("可灵主体参考只允许已确认的 v3/v4 模型及最多 4 张图片，不能使用参考视频。");
    }
    const images = await loadLockedReferenceImages(projectDir, locked);
    if (!images.length) throw new Error("未找到已确认的可灵主体参考图。");
    return { elementImages: images.map((image) => image.base64) };
  }
  const first = await loadLockedReferenceImage(projectDir, locked);
  const tail = locked.videoGenMode === "first_last" ? await loadLockedLastFrameImage(projectDir, locked) : null;
  return { imageBase64: first?.base64 ?? null, imageTailBase64: tail?.base64 ?? null };
}

export function loadLockedReferenceVideo(
  projectDir: string,
  locked: LockedGenerationInput,
  options?: { readFile?: (fd: number) => Buffer },
): { base64: string; mime: string } | null {
  if (!locked.referenceVideoMediaPath) return null;
  const absPath = resolveConfinedMediaPath(projectDir, locked.referenceVideoMediaPath);
  if (!absPath || !existsSync(absPath)) {
    throw new Error("已确认的运镜/特效参考视频文件已不存在，已拦截发送，请重新确认。");
  }
  const expectedSha = locked.referenceVideoMediaSha256?.trim();
  if (!expectedSha) {
    throw new Error("参考视频缺少确认时的内容摘要，请重新预览并确认后再生成。");
  }
  const fd = openSync(absPath, "r");
  let bytes: Buffer;
  try {
    const size = fstatSync(fd).size;
    if (size > MAX_REF_VIDEO_BYTES) {
      throw new Error("参考视频超过 25MB 传输上限，请裁剪为 3–10 秒短片段后再试。");
    }
    bytes = (options?.readFile ?? readFileSync)(fd);
  } finally {
    closeSync(fd);
  }
  const actualSha = createHash("sha256").update(bytes).digest("hex");
  if (actualSha !== expectedSha) {
    throw new Error("参考视频文件内容已变化，已拦截发送，请重新确认后再生成。");
  }
  const ext = path.extname(absPath).toLowerCase();
  const mime = ext === ".webm" ? "video/webm" : ext === ".mov" ? "video/quicktime" : "video/mp4";
  return { base64: bytes.toString("base64"), mime };
}
