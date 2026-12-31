import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, open, realpath } from "node:fs/promises";
import { canonicalJson } from "../core/json";
import type { ProjectAsset } from "../core/types";
import { currentAssetCandidates, type AssetCandidate, type FilmEntity, type FilmState } from "../film";
import { checkAbort, fingerprint, publishNew, runMedia } from "../media/process";
import type { MediaTools, ResolveMedia } from "../media/types";

export type AlphaEncoding = "channel" | "transparency-chunk" | "none";
export interface AlphaMeasurement {
  encoding: AlphaEncoding;
  decodedBitDepth: 8 | 16;
  transparent: number;
  semitransparent: number;
  opaque: number;
  total: number;
  status: "opaque" | "mixed" | "fully-transparent";
}
export interface ReferenceInspection {
  candidateId: string;
  entityId: string;
  entityKind: FilmEntity["kind"] | "unknown";
  entityName: string;
  role: string;
  variantId?: string;
  scriptRevision: string;
  outlineId: string;
  assetId: string;
  sha256: string;
  byteLength: number;
  status: "valid" | "invalid";
  format?: "png" | "jpeg";
  width?: number;
  height?: number;
  alpha?: AlphaMeasurement;
  issues: string[];
  /** Technical evidence only: no face matching, likeness or generation quality conclusions. */
  identityConsistency: "not-assessed";
  evidenceOnly: true;
  inspectionDigest: string;
}
export interface ReferenceInspectionOptions {
  /** Explicit caller requirement, never guessed from face/full-body roles or image appearance. */
  requireTransparency?: boolean;
  /** Decoded image bound, caller may intentionally choose a lower budget. */
  maxPixels?: number;
}

const STILL_INPUT = ["-protocol_whitelist", "file", "-format_whitelist", "png_pipe,jpeg_pipe"] as const;
const defaultMaxPixels = 32_000_000;

async function resolveChecked(resolve: ResolveMedia, id: string, sha256: string, byteLength: number, signal?: AbortSignal) {
  checkAbort(signal);
  const selected = await resolve(id);
  if (!(await lstat(selected)).isFile()) throw new Error("参考素材不是普通文件。");
  const path = await realpath(selected);
  const actual = await fingerprint(path, signal);
  if (actual.sha256 !== sha256 || actual.byteLength !== byteLength) throw new Error("参考素材内容或大小与登记摘要不一致。");
  return path;
}

async function pngAlphaEncoding(path: string): Promise<{ encoding: AlphaEncoding; decodedBitDepth: 8 | 16 }> {
  const file = await open(path, "r");
  try {
    const stat = await file.stat();
    const header = Buffer.alloc(33);
    if ((await file.read(header, 0, header.length, 0)).bytesRead !== header.length ||
        !header.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])) ||
        header.toString("ascii", 12, 16) !== "IHDR" || header.readUInt32BE(8) !== 13) throw new Error("PNG 文件头无效。");
    const colorType = header[25]!;
    const decodedBitDepth = header[24] === 16 ? 16 : 8;
    if (colorType === 4 || colorType === 6) return { encoding: "channel", decodedBitDepth };
    // PNG tRNS appears before IDAT. Read only chunk headers, skip payloads; no unbounded file read.
    let offset = 33;
    const chunk = Buffer.alloc(8);
    while (offset + 12 <= stat.size) {
      if ((await file.read(chunk, 0, 8, offset)).bytesRead !== 8) throw new Error("PNG 数据块不完整。");
      const length = chunk.readUInt32BE(0), type = chunk.toString("ascii", 4, 8);
      if (offset + 12 + length > stat.size) throw new Error("PNG 数据块超出文件。");
      if (type === "tRNS") return { encoding: "transparency-chunk", decodedBitDepth };
      if (type === "IDAT" || type === "IEND") break;
      offset += 12 + length;
    }
    return { encoding: "none", decodedBitDepth };
  } finally { await file.close(); }
}

interface StillInfo { format: "png" | "jpeg"; width: number; height: number; streamIndex: number }
async function probeStill(path: string, tools: MediaTools, maxPixels: number, signal?: AbortSignal): Promise<StillInfo> {
  const data = JSON.parse(await runMedia(tools.ffprobePath, [
    "-v", "error", ...STILL_INPUT, "-show_entries", "stream=index,codec_type,codec_name,width,height:format=format_name",
    "-of", "json", path,
  ], signal)) as { streams?: { index: number; codec_type: string; codec_name: string; width: number; height: number }[];
    format?: { format_name?: string } };
  const streams = data.streams ?? [];
  const stream = streams[0];
  const format = data.format?.format_name === "png_pipe" && stream?.codec_name === "png" ? "png"
    : data.format?.format_name === "jpeg_pipe" && stream?.codec_name === "mjpeg" ? "jpeg" : undefined;
  if (!stream || streams.length !== 1 || stream.codec_type !== "video" || !format ||
      !Number.isSafeInteger(stream.width) || !Number.isSafeInteger(stream.height) ||
      stream.width <= 0 || stream.height <= 0 || !Number.isSafeInteger(stream.width * stream.height) ||
      stream.width * stream.height > maxPixels) throw new Error("参考必须为可解码的单张 PNG/JPEG，且在像素预算内。");
  return { format, width: stream.width, height: stream.height, streamIndex: stream.index };
}

/** Decode at native alpha precision. RGBA8→RGBA64 conversion can rescale 255 to 65280, and RGBA16→RGBA8 can quantize near-boundary values. Avoid both. */
async function decodeAlpha(path: string, info: StillInfo, bitDepth: 8 | 16, tools: MediaTools, signal?: AbortSignal): Promise<Omit<AlphaMeasurement, "encoding" | "status" | "decodedBitDepth">> {
  const total = info.width * info.height;
  const bytesPerPixel = bitDepth === 16 ? 8 : 4;
  const expectedBytes = total * bytesPerPixel;
  checkAbort(signal);
  return await new Promise((resolve, reject) => {
    const child = spawn(tools.ffmpegPath, [
      "-hide_banner", "-nostdin", "-v", "error", "-xerror", ...STILL_INPUT, "-noautorotate", "-i", path,
      "-map", `0:${info.streamIndex}`, "-an", "-sn", "-dn", "-frames:v", "2", "-threads", "1",
      "-pix_fmt", bitDepth === 16 ? "rgba64le" : "rgba", "-f", "rawvideo", "pipe:1",
    ], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let bytes = 0, transparent = 0, semitransparent = 0, opaque = 0, low = 0;
    let fault: Error | undefined, stderr = "";
    const abort = () => { fault = new Error("参考素材检查已取消。"); child.kill("SIGKILL"); };
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    child.stdout.on("data", (chunk: Buffer) => {
      if (fault) return;
      if (bytes + chunk.length > expectedBytes) {
        fault = new Error("参考素材包含额外帧或解码尺寸不一致。"); child.kill("SIGKILL"); return;
      }
      // Only visit the alpha bytes. Chunk boundaries may split the 16-bit value.
      if (bitDepth === 8) {
        for (let i = (3 - bytes % 4 + 4) % 4; i < chunk.length; i += 4) {
          const alpha = chunk[i]!;
          if (alpha === 0) transparent++; else if (alpha === 255) opaque++; else semitransparent++;
        }
        bytes += chunk.length;
        return;
      }
      let i = (6 - bytes % 8 + 8) % 8;
      if (bytes % 8 === 7 && chunk.length) {
        const alpha = low + chunk[0]! * 256;
        if (alpha === 0) transparent++; else if (alpha === 65535) opaque++; else semitransparent++;
      }
      for (; i < chunk.length; i += 8) {
        low = chunk[i]!;
        if (i + 1 >= chunk.length) break;
        const alpha = low + chunk[i + 1]! * 256;
        if (alpha === 0) transparent++; else if (alpha === 65535) opaque++; else semitransparent++;
      }
      bytes += chunk.length;
    });
    child.stderr.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-8192); });
    child.on("error", (error) => { fault = error; });
    child.on("close", (code) => {
      signal?.removeEventListener("abort", abort);
      if (fault) { reject(fault); return; }
      if (code !== 0 || bytes !== expectedBytes || transparent + semitransparent + opaque !== total) {
        reject(new Error(`参考素材单帧解码失败或像素计数不一致（${code}）：${stderr}`)); return;
      }
      resolve({ transparent, semitransparent, opaque, total });
    });
  });
}

function hashInspection(value: Omit<ReferenceInspection, "inspectionDigest">): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}
export async function inspectReferenceAsset(
  candidate: AssetCandidate, asset: ProjectAsset, entity: FilmEntity, resolve: ResolveMedia,
  tools: MediaTools, options: ReferenceInspectionOptions = {}, signal?: AbortSignal,
): Promise<ReferenceInspection> {
  checkAbort(signal);
  const report: Omit<ReferenceInspection, "inspectionDigest"> = {
    candidateId: candidate.id, entityId: candidate.entityId, entityKind: entity.kind, entityName: entity.name,
    role: candidate.role, ...(candidate.variantId === undefined ? {} : { variantId: candidate.variantId }),
    scriptRevision: candidate.scriptRevision, outlineId: candidate.outlineId,
    assetId: asset.id, sha256: asset.sha256, byteLength: asset.byteLength, status: "invalid",
    issues: [], identityConsistency: "not-assessed", evidenceOnly: true,
  };
  try {
    const maxPixels = options.maxPixels ?? defaultMaxPixels;
    if (!Number.isSafeInteger(maxPixels) || maxPixels < 1 || maxPixels > defaultMaxPixels) throw new Error("参考像素预算无效。");
    if (candidate.entityId !== entity.id || candidate.assetId !== asset.id || asset.kind !== "image" ||
        !candidate.role.trim()) throw new Error("参考候选或角色/场景/道具身份与素材错配。");
    const path = await resolveChecked(resolve, asset.id, asset.sha256, asset.byteLength, signal);
    const info = await probeStill(path, tools, maxPixels, signal);
    const alphaInfo = info.format === "png" ? await pngAlphaEncoding(path) : { encoding: "none" as const, decodedBitDepth: 8 as const };
    const measurement = await decodeAlpha(path, info, alphaInfo.decodedBitDepth, tools, signal);
    // Recheck exact original bytes after FFmpeg; no stale metadata from a file changed during decode.
    await resolveChecked(resolve, asset.id, asset.sha256, asset.byteLength, signal);
    report.format = info.format; report.width = info.width; report.height = info.height;
    report.alpha = { ...measurement, ...alphaInfo, status: measurement.opaque === measurement.total ? "opaque"
      : measurement.transparent === measurement.total ? "fully-transparent" : "mixed" };
    if (report.alpha.status === "fully-transparent") report.issues.push("参考图完全透明，没有可见像素。");
    if (options.requireTransparency && report.alpha.status === "opaque") report.issues.push("明确要求透明背景，但实际解码全部像素不透明。");
    report.status = report.issues.length ? "invalid" : "valid";
  } catch (error) {
    checkAbort(signal);
    report.issues.push(error instanceof Error ? error.message : "无法检查参考素材。");
  }
  return { ...report, inspectionDigest: hashInspection(report) };
}

/** Current explicitly adopted variants/roles only; old selections stay historical and are never re-adopted. */
export async function inspectSelectedReferences(
  film: FilmState, assets: readonly ProjectAsset[], resolve: ResolveMedia,
  tools: MediaTools, options: ReferenceInspectionOptions = {}, signal?: AbortSignal,
): Promise<ReferenceInspection[]> {
  const reports: ReferenceInspection[] = [];
  for (const candidate of currentAssetCandidates(film)) {
    checkAbort(signal);
    const asset = assets.find((item) => item.id === candidate.assetId);
    const entity = film.outline?.entities.find((item) => item.id === candidate.entityId);
    if (!asset || !entity) {
      const report: Omit<ReferenceInspection, "inspectionDigest"> = {
        candidateId: candidate.id, entityId: candidate.entityId,
        entityKind: entity?.kind ?? "unknown", entityName: entity?.name ?? "未知身份",
        role: candidate.role, ...(candidate.variantId === undefined ? {} : { variantId: candidate.variantId }),
        scriptRevision: candidate.scriptRevision, outlineId: candidate.outlineId, assetId: candidate.assetId,
        sha256: asset?.sha256 ?? "", byteLength: asset?.byteLength ?? 0, status: "invalid",
        issues: ["当前参考身份或已登记素材缺失。"], identityConsistency: "not-assessed", evidenceOnly: true,
      };
      reports.push({ ...report, inspectionDigest: hashInspection(report) });
      continue;
    }
    reports.push(await inspectReferenceAsset(candidate, asset, entity, resolve, tools, options, signal));
  }
  return reports;
}

export interface ContactSheet {
  path: string;
  sha256: string;
  byteLength: number;
  width: number;
  height: number;
  tiles: { index: number; candidateId: string; entityId: string; variantId?: string; role: string; inspectionDigest: string; x: number; y: number; width: number; height: number }[];
  identityConsistency: "not-assessed";
  evidenceOnly: true;
}

/** One local PNG sheet on a visibly neutral background, with exact tile identities in metadata. */
export async function createReferenceContactSheet(
  inspections: readonly ReferenceInspection[], resolve: ResolveMedia, outputPath: string,
  tools: MediaTools, signal?: AbortSignal,
): Promise<ContactSheet> {
  checkAbort(signal);
  if (!inspections.length || inspections.length > 12 || inspections.some((entry) => entry.status !== "valid" || !entry.format)) {
    throw new Error("请选择 1–12 张通过技术检查的参考图生成联系表。");
  }
  const fixed = structuredClone(inspections);
  const paths: string[] = [];
  for (const entry of fixed) {
    const { inspectionDigest, ...body } = entry;
    if (hashInspection(body) !== inspectionDigest) throw new Error("参考检查依据已变化。");
    paths.push(await resolveChecked(resolve, entry.assetId, entry.sha256, entry.byteLength, signal));
  }
  const tileWidth = 320, tileHeight = 240, columns = Math.min(3, fixed.length), rows = Math.ceil(fixed.length / columns);
  const tiles = fixed.map((entry, index) => ({
    index, candidateId: entry.candidateId, entityId: entry.entityId, role: entry.role,
    ...(entry.variantId === undefined ? {} : { variantId: entry.variantId }), inspectionDigest: entry.inspectionDigest,
    x: index % columns * tileWidth, y: Math.floor(index / columns) * tileHeight, width: tileWidth, height: tileHeight,
  }));
  await publishNew(outputPath, ".png", signal, async (temporary) => {
    const filters = paths.flatMap((_, i) => [
      `color=c=0x606060:s=${tileWidth}x${tileHeight}:r=1[bg${i}]`,
      `[${i}:v]scale=${tileWidth}:${tileHeight}:force_original_aspect_ratio=decrease,setsar=1,format=rgba[fg${i}]`,
      `[bg${i}][fg${i}]overlay=(W-w)/2:(H-h)/2:shortest=1:format=rgb,format=rgb24[t${i}]`,
    ]);
    if (fixed.length > 1) {
      filters.push(fixed.map((_, i) => `[t${i}]`).join("") +
        `xstack=inputs=${fixed.length}:layout=${tiles.map((tile) => `${tile.x}_${tile.y}`).join("|")}:fill=0x606060:shortest=1[sheet]`);
    }
    await runMedia(tools.ffmpegPath, [
      "-hide_banner", "-nostdin", "-v", "error", "-xerror",
      ...paths.flatMap((path) => [...STILL_INPUT, "-noautorotate", "-i", path]),
      "-filter_complex_threads", "1", "-filter_complex", filters.join(";"),
      "-map", fixed.length > 1 ? "[sheet]" : "[t0]", "-frames:v", "1", "-threads", "1", "-f", "image2", temporary,
    ], signal);
    for (const entry of fixed) await resolveChecked(resolve, entry.assetId, entry.sha256, entry.byteLength, signal);
    const probe = await probeStill(temporary, tools, defaultMaxPixels, signal);
    if (probe.width !== columns * tileWidth || probe.height !== rows * tileHeight || probe.format !== "png") {
      throw new Error("联系表渲染尺寸或格式不一致。");
    }
  });
  const result = await fingerprint(outputPath, signal);
  return { path: outputPath, ...result, width: columns * tileWidth, height: rows * tileHeight, tiles,
    identityConsistency: "not-assessed", evidenceOnly: true };
}

export { inspectMultiAngleConsistency, type AngleConsistencyReport } from "./consistency";
