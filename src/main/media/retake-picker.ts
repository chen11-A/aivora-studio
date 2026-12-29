import { randomUUID } from "node:crypto";
import path from "node:path";
import { retakeWindowIssue, type RetakeChoice, type RetakePlan, type RetakeStep } from "../../shared/retake-window";
import { sameTrialWindow } from "../../shared/retake-trials";
import { sha256FileSyncChunked } from "../storage/cas-file";
import { frameBoundary, localVideo, readFrameClock } from "./frame-clock";
import { probeFfmpegStatus, runMediaBinaryBuffer } from "./ffmpeg-locator";
import { validateRetakeFormat } from "./segment-retake";
import type { Shot } from "../../shared/types/domain";
import { rankRetakeWindows, retakeJoints, visibleStarts } from "../../shared/retake-ranking";
import type { bindRetakeSource } from "./retake-source";

type Entry = {
  key: string; expires: number; choice: RetakeChoice;
  file: string; patchSha: string; baseSha: string;
  base: string; viewed: Set<string>; binding?: ReturnType<typeof bindRetakeSource>;
  trial?: { plan: RetakePlan; verify: () => void };
};
const entries = new Map<string, Entry>();

function current(key: string, token: string) {
  const entry = entries.get(token);
  if (!entry || entry.expires <= Date.now() || entry.key !== key)
    throw Error("补片选择已过期或目标已变，请重新选片。");
  entry.binding?.verify();
  entry.trial?.verify();
  if (entry.patchSha !== sha256FileSyncChunked(entry.file) || entry.baseSha !== sha256FileSyncChunked(entry.base)) {
    entries.delete(token);
    throw Error("补片内容已变，请重新选片。");
  }
  return entry;
}

export async function inspectChoice(ffprobePath: string, source: Awaited<ReturnType<typeof readFrameClock>>,
  file: string, inSec: number, outSec: number, binding?: ReturnType<typeof bindRetakeSource>): Promise<RetakeChoice> {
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
  return { token: randomUUID(), fps, frames: patch.count, baseFrames: source.count,
    length, targetFirst: start + 1, source: binding?.source,
    label: binding?.version ? "本镜 V" + binding.version : path.basename(file) };
}

export function replaceChoices(key: string, selected: Omit<Entry, "key" | "viewed" | "expires">[]) {
  for (const [token, old] of entries) {
    if (old.key === key || old.expires <= Date.now()) entries.delete(token);
  }
  for (const item of selected) {
    if (!!item.binding?.trial !== !!item.trial) throw Error("试排须锁定单次动作和已看的原速窗口。");
    if (entries.size >= 24) entries.delete(entries.keys().next().value!);
    entries.set(item.choice.token, { ...item, key, viewed: new Set(), expires: Date.now() + 30 * 60_000 });
  }
}

export function discardTrials(key: string, tokens: string[]) {
  for (const token of tokens) {
    const old = entries.get(token);
    if (old?.key === key && old.trial) entries.delete(token);
  }
  return { ok: true, message: "已撤销试排，未写入候选。" };
}

export async function pickRetake(key: string, file: string, base: string, inSec: number, outSec: number,
  binding?: ReturnType<typeof bindRetakeSource>) {
  const { ffprobePath } = await probeFfmpegStatus();
  if (!ffprobePath) throw Error("本机缺少 FFprobe，无法核对帧率。");
  const patchSha = sha256FileSyncChunked(file);
  if (binding && binding.digest !== patchSha) throw Error("选片时补片内容变化。");
  const baseSha = sha256FileSyncChunked(base);
  const source = await readFrameClock(ffprobePath, base);
  const choice = await inspectChoice(ffprobePath, source, file, inSec, outSec, binding);
  if (sha256FileSyncChunked(file) !== patchSha || sha256FileSyncChunked(base) !== baseSha)
    throw Error("素材在选片过程中变化，请重新选择。");
  binding?.verify();
  replaceChoices(key, [{ file, base, choice, patchSha, baseSha, binding }]);
  return { ok: true, choice, message: "已核对帧率和尺寸，请标明要保留的动作和补片起帧。" };
}

export async function viewRetake(key: string, step: Extract<RetakeStep, { kind: "view" }>) {
  const { ffmpegPath } = await probeFfmpegStatus();
  if (!ffmpegPath) throw Error("本机缺少 FFmpeg，无法查看补片。");
  const entry = current(key, step.token);
  const file = step.base ? entry.base : entry.file;
  const frames = step.base ? entry.choice.baseFrames ?? 0 : entry.choice.frames;
  if (!Number.isSafeInteger(step.frame) || step.frame < 1 || step.frame > frames)
    throw Error("请指定补片范围内的帧号。");
  if (entry.trial && !retakeJoints(entry.trial.plan.window.first, entry.choice.length, entry.choice.targetFirst,
      entry.choice.baseFrames!, entry.choice.previewRange).some(j => j.frame === step.frame && j.base === !!step.base))
    throw Error("试排只允许查看已核窗口的接点。");
  const filter = "trim=start_frame=" + (step.frame - 1) + ":end_frame=" + step.frame +
    ",scale=640:640:force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1";
  const { stdout } = await runMediaBinaryBuffer(ffmpegPath, ["-v", "error", "-nostdin", "-xerror", ...localVideo,
    "-i", file, "-map", "0:v:0", "-an", "-vf", filter, "-frames:v", "1", "-c:v", "mjpeg",
    "-threads:v", "1", "-q:v", "3", "-f", "mjpeg", "pipe:1"], { maxBytes: 2 * 1024 * 1024, timeoutMs: 30000 });
  if (stdout.length < 4 || stdout.readUInt16BE(0) !== 0xffd8 || stdout.readUInt16BE(stdout.length - 2) !== 0xffd9)
    throw Error("补片帧读取失败。");
  current(key, step.token).viewed.add((step.base ? "base" : "patch") + step.frame);
  return { ok: true, frameUrl: "data:image/jpeg;base64," + stdout.toString("base64"), message: "已读取补片画面。" };
}

export const stride = 16 * 16 * 3;
export async function signatures(ffmpegPath: string, path: string, count: number, first = 1, last = count) {
  const trim = "trim=start_frame=" + (first - 1) + ":end_frame=" + last + ",";
  const { stdout } = await runMediaBinaryBuffer(ffmpegPath, ["-v", "error", "-nostdin", "-xerror", ...localVideo,
    "-i", path, "-map", "0:v:0", "-an", "-vf", trim + "scale=16:16:flags=area,format=rgb24", "-fps_mode", "passthrough",
    "-c:v", "rawvideo", "-threads:v", "1", "-f", "rawvideo", "pipe:1"],
    { maxBytes: count * stride + 1, timeoutMs: 30_000 });
  if (stdout.length !== (last - first + 1) * stride) throw Error("解码帧数与选片时不一致，未推荐起帧。");
  // Keep absolute frame indices. The filter emits no samples outside a release.
  if (first === 1 && last === count) return stdout;
  const result = Buffer.alloc(count * stride);
  stdout.copy(result, (first - 1) * stride);
  return result;
}

export async function rankRetake(key: string, step: Extract<RetakeStep, { kind: "rank" }>, shot: Shot, shots: readonly Shot[]) {
  const { ffmpegPath } = await probeFfmpegStatus();
  if (!ffmpegPath) throw Error("本机缺少 FFmpeg，无法比较接缝。");
  const { file, base, choice, trial } = current(key, step.token);
  if (trial) throw Error("试排不能改换已核的标记或窗口。");
  const visible = visibleStarts(shot, choice, step.window, shots);
  if (visible.problem) throw Error(visible.problem);
  const ranked = rankRetakeWindows(await signatures(ffmpegPath, base, choice.baseFrames!), await signatures(ffmpegPath, file, choice.frames),
    stride, choice.targetFirst, choice.length, step.window, visible);
  current(key, step.token);
  return { ok: true, choice: { ...choice, ranked }, message: "已按原速标记和接缝画面差异排序。" };
}

export function consumeRetake(key: string, step: Extract<RetakeStep, { kind: "commit" }>, shot: Shot) {
  const entry = current(key, step.token);
  const plan = entry.trial?.plan;
  if (plan && (step.watchedTrial !== true || !sameTrialWindow(step.window, plan.window)))
    throw Error("请完整播放所选试排并确认原窗口，未加入候选。");
  const issue = retakeWindowIssue(entry.choice.frames, entry.choice.length, step.window);
  if (issue) throw Error(issue);
  const visible = visibleStarts(shot, entry.choice, step.window);
  if (visible.problem || step.window.first < visible.low || step.window.first > visible.high)
    throw Error(visible.problem || "当前起帧会使必保动作被裁掉，请重新选择。");
  const { source, length, targetFirst, baseFrames } = entry.choice;
  if (source && (step.checkedContinuity !== true ||
      retakeJoints(step.window.first, length, targetFirst, baseFrames!, entry.choice.previewRange).some(joint =>
        !entry.viewed.has((joint.base ? "base" : "patch") + joint.frame))))
    throw Error("请先预览接点并确认动作、遮挡及出入态连续。");
  const verify = () => {
    entry.binding?.verify();
    entry.trial?.verify();
    if (sha256FileSyncChunked(entry.file) !== entry.patchSha || sha256FileSyncChunked(entry.base) !== entry.baseSha)
      throw Error("合成后底片或补片内容已变化，未保存。");
  };
  replaceChoices(key, []);
  const locked = plan ? "试排「" + plan.style + "」 · " + plan.action + " · 尝试 " + plan.attemptId +
    (entry.binding?.trial?.localUse ? "（仅限另批片段）" : "") + "。" : "";
  return { replacementAbsPath: entry.file, expectedPatchSha: entry.patchSha, expectedBaseSha: entry.baseSha,
    window: plan?.window ?? step.window, verify,
    origin: source ? { choice: entry.choice, first: step.window.first,
      releasedAttemptId: entry.binding?.trial?.localUse ? entry.binding.trial.id : undefined } : undefined,
    evidence: source ? locked + "本镜 V" + entry.binding?.version + "（" + source.takeId + "，审片修订 " +
      source.revision + "）已确认本机使用和接点。" : "" };
}
