import { spawn } from "node:child_process";
import { detectRasterImageMime } from "../providers/model-registry";
import { probeFfmpegStatus } from "../media/ffmpeg-locator";

const MAX_DIRECT = 4 * 1024 * 1024;
export async function prepareReferenceImageBytes(bytes: Buffer, maxBytes = MAX_DIRECT): Promise<{ base64: string; mime: "image/png" | "image/jpeg" | "image/webp"; compressed: boolean }> {
  const detected = detectRasterImageMime(bytes);
  if (!detected) throw new Error("参考图不是有效的 PNG/JPEG/WebP 栅格图像，已拦截上传。");
  if (bytes.length <= maxBytes) return { base64: bytes.toString("base64"), mime: detected.mime, compressed: false };
  const ff = await probeFfmpegStatus();
  if (!ff.ffmpegPath) throw new Error("参考图过大且缺少 FFmpeg，已阻止发送。");
  const output = await new Promise<Buffer>((resolve, reject) => {
    const child = spawn(ff.ffmpegPath!, ["-hide_banner", "-loglevel", "error", "-nostdin", "-i", "pipe:0", "-vf", "scale='min(2048,iw)':'min(2048,ih)':force_original_aspect_ratio=decrease", "-frames:v", "1", "-q:v", "3", "-f", "image2pipe", "-vcodec", "mjpeg", "pipe:1"], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true, shell: false });
    const chunks: Buffer[] = []; let total = 0, stderr = "", finished = false, tooLarge = false;
    const timer = setTimeout(() => child.kill(), 25000); timer.unref();
    child.stdout.on("data", (chunk: Buffer) => { total += chunk.length; if (total > maxBytes) { tooLarge = true; child.kill(); } else chunks.push(chunk); });
    child.stderr.on("data", (chunk: Buffer) => { if (stderr.length < 2000) stderr += chunk.toString("utf8").slice(0, 2000 - stderr.length); });
    child.stdin.on("error", () => { /* child close reports the conversion failure */ });
    child.once("error", (error) => { if (finished) return; finished = true; clearTimeout(timer); reject(error); });
    child.once("close", (code) => { if (finished) return; finished = true; clearTimeout(timer); if (code !== 0 || tooLarge) reject(new Error(tooLarge ? "转换后的参考图仍超过上传上限。" : `参考图转换失败：${stderr.trim().slice(-300)}`)); else resolve(Buffer.concat(chunks)); });
    child.stdin.end(bytes);
  });
  if (!output.length || detectRasterImageMime(output)?.mime !== "image/jpeg") throw new Error("参考图转换结果无效，已阻止发送。");
  return { base64: output.toString("base64"), mime: "image/jpeg", compressed: true };
}
