import { stat, readFile } from "node:fs/promises";
import { canonicalJson } from "../core/json";
import { probeMedia, type MediaTools } from "../media";
import { capabilityReason, digest, requestId, type ModelCapability, type PreparedRequest, type Target } from "./contracts";

export type OmniMode = "text" | "first-frame" | "first-last" | "references";
export type OmniResolution = "360p" | "720p" | "1080p" | "4k";
export interface OmniReference {
  readonly mimeType: "image/png" | "image/jpeg" | "video/mp4";
  readonly bytes: Uint8Array;
  readonly sha256: string;
  readonly durationTick?: number;
}
export interface OmniVideoInput {
  readonly mode: OmniMode;
  readonly prompt: string;
  readonly durationSeconds: number;
  readonly resolution: OmniResolution;
  readonly aspectRatio: "16:9" | "9:16";
  readonly references: readonly OmniReference[];
}
export const OMNI_MODEL_ID = "gemini-omni-1.2-flash";
const MAX_INLINE_BYTES = 16 * 1024 * 1024; // local bounded request; no automatic lossy resize or upload fallback
export function isMp4(bytes: Uint8Array): boolean {
  return bytes.length >= 16 && Buffer.from(bytes.subarray(4,8)).toString("ascii") === "ftyp";
}
function isImage(bytes: Uint8Array, mimeType: string): boolean {
  const b = Buffer.from(bytes);
  return mimeType === "image/png" ? b.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])) :
    mimeType === "image/jpeg" && b.length >= 4 && b[0] === 0xff && b[1] === 0xd8 && b[b.length-2] === 0xff && b[b.length-1] === 0xd9;
}
/** Backend reads only a selected immutable project asset, verifies actual bytes
 * and decoded kind/duration via FFprobe before preparing any external request. */
export async function readOmniReference(path: string, mimeType: OmniReference["mimeType"] | "image/auto", expectedSha256: string, tools: MediaTools, signal?: AbortSignal): Promise<OmniReference> {
  const info = await stat(path);
  if (!info.isFile() || info.size < 1 || info.size > MAX_INLINE_BYTES) throw new Error("引用素材大小不在当前内联上传范围内。");
  const probe = await probeMedia(path, tools, signal);
  const bytes = await readFile(path, { signal });
  if (digest(bytes) !== expectedSha256 || bytes.length !== info.size) throw new Error("引用素材内容已变化。");
  if (mimeType === "video/mp4") {
    if (!probe.video || !isMp4(bytes) || probe.durationTick > 720_000) throw new Error("视频参考必须是真实 MP4 且不超过 3 秒。");
    return { mimeType, bytes, sha256: expectedSha256, durationTick: probe.durationTick };
  }
  // Content-addressed project media uses a neutral .media suffix. If the caller
  // requests an image without an asserted codec, identify only approved signatures.
  const actualMime = mimeType === "image/auto"
    ? (isImage(bytes, "image/png") ? "image/png" : isImage(bytes, "image/jpeg") ? "image/jpeg" : null)
    : mimeType;
  if (!probe.image || !actualMime || !isImage(bytes, actualMime)) throw new Error("图片参考必须为真实 PNG/JPEG。");
  return { mimeType: actualMime, bytes, sha256: expectedSha256 };
}
export function prepareOmniVideoRequest(capability: ModelCapability, target: Target, attemptId: string, input: OmniVideoInput, now = Date.now()): PreparedRequest {
  const { scope } = capability;
  const reason = capabilityReason(capability, scope, "video", now);
  if (reason) throw new Error(reason);
  if ((scope.provider ?? "google") !== "google" || scope.model !== OMNI_MODEL_ID || scope.modelVersion !== OMNI_MODEL_ID) {
    throw new Error("Omni adapter 只支持文档明确的 Omni 1.2 Flash 模型，不能隐式换版本。");
  }
  if (![target.projectId,target.targetId,target.revision,attemptId,input.prompt].every(v => typeof v === "string" && v.trim())) throw new Error("视频请求缺少来源、尝试标识或提示词。");
  if (!capability.omni!.modes.includes(input.mode) || !capability.omni!.resolutions.includes(input.resolution) ||
      !["360p","720p","1080p","4k"].includes(input.resolution) || !["16:9","9:16"].includes(input.aspectRatio)) throw new Error("所需视频模式、分辨率或宽高比未验证。");
  if (!Number.isInteger(input.durationSeconds) || input.durationSeconds < 3 || input.durationSeconds > 15 ||
      (input.mode === "first-last" && input.durationSeconds > 10)) throw new Error("视频时长不符合模式能力。");
  const images = input.references.filter(r => r.mimeType !== "video/mp4");
  const videos = input.references.filter(r => r.mimeType === "video/mp4");
  const allowed = input.mode === "text" ? images.length + videos.length === 0 :
    input.mode === "first-frame" ? images.length === 1 && !videos.length :
    input.mode === "first-last" ? images.length === 2 && !videos.length :
    input.mode === "references" && images.length <= 6 && videos.length <= (input.durationSeconds > 10 ? 1 : 3) && images.length + videos.length > 0;
  if (!allowed) throw new Error("首尾帧、普通视频生成及参考素材模式互斥或数量超限。");
  let size = 0;
  const content = input.references.map(r => {
    const bytes = Buffer.from(r.bytes);
    size += bytes.length;
    if (!bytes.length || size > MAX_INLINE_BYTES || digest(bytes) !== r.sha256) throw new Error("参考素材摘要或内联大小无效。");
    const video = r.mimeType === "video/mp4";
    if (video ? (!isMp4(bytes) || !Number.isSafeInteger(r.durationTick) || r.durationTick! <= 0 || r.durationTick! > 720_000) :
      !isImage(bytes,r.mimeType)) throw new Error("参考素材类型或时长无效。");
    return { type: video ? "video" : "image", mime_type: r.mimeType, data: bytes.toString("base64") };
  });
  // Explicitly constrain the approved mode in the initial request; never pay for
  // an inference-based attempt and then silently repeat with a task parameter.
  const task = input.mode === "text" ? "text_to_video" : input.mode === "references" ? "reference_to_video" : "image_to_video";
  const body = canonicalJson({
    model: scope.model, input: [...content, {type:"text",text:input.prompt}],
    generation_config: { video_config: { task } },
    response_format: { type:"video", duration:`${input.durationSeconds}s`, resolution:input.resolution, aspect_ratio:input.aspectRatio, delivery:"uri" },
    // URI delivery uses provider storage. This is part of the immutable approval.
    store: true, background: false, stream: false,
  });
  const request = { task: "video" as const, scope: Object.freeze({ ...scope }), target: Object.freeze({ ...target }), attemptId, body };
  return Object.freeze({ ...request, id: requestId(request) });
}
