import { randomUUID } from "node:crypto";
import path from "node:path";
import { retakeWindowIssue, type RetakeChoice, type RetakeStep } from "../../shared/retake-window";
import { sha256FileSyncChunked } from "../storage/cas-file";
import { frameBoundary, localVideo, readFrameClock } from "./frame-clock";
import { probeFfmpegStatus, runMediaBinaryBuffer } from "./ffmpeg-locator";
import { validateRetakeFormat } from "./segment-retake";

type Entry = {
  key: string; expires: number; choice: RetakeChoice;
  file: string; patchSha: string; baseSha: string;
};
const entries = new Map<string, Entry>();

function current(key: string, token: string) {
  const entry = entries.get(token);
  if (!entry || entry.expires <= Date.now() || entry.key !== key)
    throw Error("补片选择已过期或目标已变，请重新选片。");
  if (entry.patchSha !== sha256FileSyncChunked(entry.file)) {
    entries.delete(token);
    throw Error("补片内容已变，请重新选片。");
  }
  return entry;
}

export async function pickRetake(key: string, file: string, base: string, inSec: number, outSec: number) {
  const { ffprobePath } = await probeFfmpegStatus();
  if (!ffprobePath) throw Error("本机缺少 FFprobe，无法核对帧率。");
  const patchSha = sha256FileSyncChunked(file);
  const baseSha = sha256FileSyncChunked(base);
  const source = await readFrameClock(ffprobePath, base);
  const patch = await readFrameClock(ffprobePath, file);
  validateRetakeFormat(source);
  validateRetakeFormat(patch);
  const { fps } = source;
  if (source.audio.length > 1) throw Error("多音轨原片暂不支持局部补拍。");
  if (patch.fps !== fps || patch.video.width !== source.video.width || patch.video.height !== source.video.height)
    throw Error("仅接受与原片同尺寸同帧率的补片，不变速或缩放。");
  const start = frameBoundary(inSec, fps), end = frameBoundary(outSec, fps);
  const length = end - start;
  if (start < 0 || end > source.count || length < 1) throw Error("目标范围越界，请复核原片帧号。");
  if (patch.count < length) throw Error("补片比目标少 " + (length - patch.count) + " 帧，原速无解。请换片或重新选目标。");
  if (sha256FileSyncChunked(file) !== patchSha || sha256FileSyncChunked(base) !== baseSha)
    throw Error("素材在选片过程中变化，请重新选择。");
  for (const [token, old] of entries) {
    if (old.key === key || old.expires <= Date.now()) entries.delete(token);
  }
  if (entries.size >= 24) entries.delete(entries.keys().next().value!);
  const choice = { token: randomUUID(), fps, frames: patch.count, length, targetFirst: start + 1, label: path.basename(file) };
  entries.set(choice.token, { key, file, choice, patchSha, baseSha, expires: Date.now() + 30 * 60_000 });
  return { ok: true, choice, message: "已核对帧率和尺寸，请标明要保留的动作和补片起帧。" };
}

export async function viewRetake(key: string, step: Extract<RetakeStep, { kind: "view" }>) {
  const { ffmpegPath } = await probeFfmpegStatus();
  if (!ffmpegPath) throw Error("本机缺少 FFmpeg，无法查看补片。");
  const { file, choice } = current(key, step.token);
  if (!Number.isSafeInteger(step.frame) || step.frame < 1 || step.frame > choice.frames)
    throw Error("请指定补片范围内的帧号。");
  const filter = "trim=start_frame=" + (step.frame - 1) + ":end_frame=" + step.frame +
    ",scale=640:640:force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1";
  const { stdout } = await runMediaBinaryBuffer(ffmpegPath, ["-v", "error", "-nostdin", "-xerror", ...localVideo,
    "-i", file, "-map", "0:v:0", "-an", "-vf", filter, "-frames:v", "1", "-c:v", "mjpeg",
    "-threads:v", "1", "-q:v", "3", "-f", "mjpeg", "pipe:1"], { maxBytes: 2 * 1024 * 1024, timeoutMs: 30000 });
  if (stdout.length < 4 || stdout.readUInt16BE(0) !== 0xffd8 || stdout.readUInt16BE(stdout.length - 2) !== 0xffd9)
    throw Error("补片帧读取失败。");
  current(key, step.token);
  return { ok: true, frameUrl: "data:image/jpeg;base64," + stdout.toString("base64"), message: "已读取补片画面。" };
}

export function consumeRetake(key: string, step: Extract<RetakeStep, { kind: "commit" }>) {
  const entry = current(key, step.token);
  const issue = retakeWindowIssue(entry.choice.frames, entry.choice.length, step.window);
  if (issue) throw Error(issue);
  entries.delete(step.token);
  return { replacementAbsPath: entry.file, expectedPatchSha: entry.patchSha, expectedBaseSha: entry.baseSha,
    window: step.window };
}
