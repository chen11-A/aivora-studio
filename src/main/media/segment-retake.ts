import { retakeWindowIssue, type RetakeWindow } from "../../shared/retake-window";
import { constants } from "node:fs";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { sha256FileSyncChunked } from "../storage/cas-file";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";
import { frameBoundary, localVideo, readFrameClock } from "./frame-clock";

const bounded = { timeoutMs: 120_000 };
const decoder = ["-v", "error", "-nostdin", "-xerror", ...localVideo];

async function videoHashes(bin: string, file: string, count: number) {
  const out = await runMediaBinary(bin, [...decoder, "-i", file, "-map", "0:v:0", "-an",
    "-frames:v", String(count), "-fps_mode", "passthrough", "-c:v", "rawvideo", "-threads:v", "1",
    "-f", "framehash", "-hash", "sha256", "-"], bounded);
  const hashes = out.stdout.split(/\r?\n/).filter(row => row.trim() && !row.startsWith("#"))
    .map(row => row.split(",").at(-1)?.trim() ?? "");
  if (hashes.length !== count || !hashes.every(s => /^[a-f0-9]{64}$/i.test(s)))
    throw Error("逐帧校验数量不符，未保存候选。");
  return hashes;
}

async function audioHash(bin: string, file: string) {
  const out = await runMediaBinary(bin, [...decoder, "-i", file, "-map", "0:a:0", "-vn",
    "-c:a", "pcm_f32le", "-f", "hash", "-hash", "sha256", "-"], bounded);
  const hash = out.stdout.trim();
  if (!/^SHA256=[a-f0-9]{64}$/i.test(hash)) throw Error("无法核对解码原声，未保存候选。");
  return hash;
}

type Clock = Awaited<ReturnType<typeof readFrameClock>>;
export function validateRetakeFormat({ video }: Clock) {
  if (video.pix_fmt !== "yuv420p" || video.width % 2 || video.height % 2 ||
      ![undefined, "1:1", "N/A"].includes(video.sample_aspect_ratio) ||
      video.side_data_list?.some(s => s.rotation))
    throw Error("仅支持正向方形像素、偶数尺寸的 YUV420P 视频，未转换或缩放原片。");
}

function audioClock({ audio }: Clock) {
  return JSON.stringify(audio.map(s => [s.start_time, s.channels, s.sample_rate]));
}

/** Source time [inSec,outSec), never expand into a protected neighbour. */
export async function spliceVideoSegmentRetake(params: {
  baseVideoAbsPath: string;
  replacementAbsPath: string;
  window?: RetakeWindow;
  expectedPatchSha?: string;
  expectedBaseSha?: string;
  inSec: number;
  outSec: number;
  outputAbsPath: string;
}): Promise<{ ok: boolean; totalDurationSec: number; replacedDurationSec: number; message: string }> {
  const { baseVideoAbsPath: base, replacementAbsPath: replacement, outputAbsPath } = params;
  let totalDurationSec = 0;
  let dir: string | undefined;
  try {
    const { ffmpegPath, ffprobePath } = await probeFfmpegStatus();
    if (!ffmpegPath || !ffprobePath) throw Error("局部补拍需要本机 FFmpeg 与 FFprobe。");
    const beforeSha = sha256FileSyncChunked(base);
    const replacementSha = sha256FileSyncChunked(replacement);
    if (params.expectedPatchSha !== undefined && params.expectedPatchSha !== replacementSha ||
        params.expectedBaseSha !== undefined && params.expectedBaseSha !== beforeSha)
      throw Error("底片或补片与选窗时不一致，请重新选片。");
    const source = await readFrameClock(ffprobePath, base);
    const patch = await readFrameClock(ffprobePath, replacement);
    validateRetakeFormat(source);
    validateRetakeFormat(patch);
    const { fps, count, video } = source;
    totalDurationSec = count / fps;
    const start = frameBoundary(params.inSec, fps);
    const end = frameBoundary(params.outSec, fps);
    const length = end - start;
    if (start < 0 || length < 1 || end > count) throw Error("指定范围越界，至少选择原片一帧。");
    if (source.audio.length > 1) throw Error("多音轨原片暂不支持局部补拍。");
    if (patch.fps !== fps || patch.video.width !== video.width || patch.video.height !== video.height)
      throw Error("替换段须与原片尺寸及帧率相同。未自动变速、裁边或补帧。");
    const window: RetakeWindow | undefined = params.window === undefined && patch.count === length
      ? { first: 1, actionFirst: 1, actionLast: length } : params.window;
    const issue = retakeWindowIssue(patch.count, length, window);
    if (issue || !window) throw Error(issue ?? "补片取窗无效。");
    const offset = window.first - 1;

    dir = await mkdtemp(path.join(tmpdir(), "aivora-retake-"));
    const result = path.join(dir, "candidate.mp4");
    const parts: string[] = [];
    const slice = (input: number, first: number, last: number) => {
      if (last > first) parts.push("[" + input + ":v:0]trim=start_frame=" + first + ":end_frame=" +
        last + ",setsar=1,settb=1/" + fps + ",setpts=N[p" + parts.length + "]");
    };
    slice(0, 0, start);
    slice(1, offset, offset + length);
    slice(0, end, count);
    const join = parts.map((_, i) => "[p" + i + "]").join("") + "concat=n=" + parts.length +
      ":v=1:a=0,settb=1/" + fps + ",setpts=N[out]";
    const colors = [
      ["-colorspace", video.color_space], ["-color_trc", video.color_transfer],
      ["-color_primaries", video.color_primaries], ["-color_range", video.color_range],
    ].flatMap(([key, value]) => key && value && value !== "unknown" ? [key, value] : []);
    await runMediaBinary(ffmpegPath, [...decoder, "-i", base, ...localVideo, "-i", replacement,
      "-filter_complex_threads", "1", "-filter_complex", [...parts, join].join(";"),
      "-map", "[out]", "-map", "0:a:0?", "-c:a", "copy", "-c:v", "libx264", "-threads:v", "2",
      "-qp", "0", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-r", String(fps), ...colors, "-n", result], bounded);
    const checked = await readFrameClock(ffprobePath, result);
    if (checked.count !== count || checked.fps !== fps || checked.video.width !== video.width ||
        checked.video.height !== video.height || audioClock(checked) !== audioClock(source))
      throw Error("候选尺寸、时基、长度或音轨位置有变化，未保存。");
    const original = await videoHashes(ffmpegPath, base, count);
    const incoming = (await videoHashes(ffmpegPath, replacement, offset + length)).slice(offset);
    const final = await videoHashes(ffmpegPath, result, count);
    if (final.some((value, i) => value !== (i >= start && i < end ? incoming[i - start] : original[i])))
      throw Error("逐帧核对发现候选与指定素材不符，未保存。");
    if (source.audio.length && await audioHash(ffmpegPath, base) !== await audioHash(ffmpegPath, result))
      throw Error("候选解码声音与原片不一致，未保存。");
    if (beforeSha !== sha256FileSyncChunked(base) || replacementSha !== sha256FileSyncChunked(replacement))
      throw Error("处理中素材内容已变，请重新选片。");
    await copyFile(result, outputAbsPath, constants.COPYFILE_EXCL);
    return {
      ok: true, totalDurationSec, replacedDurationSec: length / fps,
      message: "按原片 " + fps + " 帧/秒替换第 " + (start + 1) + "–" + end + " 帧（从 1 数，含两端），" +
        "原速采用补片第 " + window.first + "–" + (offset + length) + " 帧，必保动作 " +
        window.actionFirst + "–" + window.actionLast + " 帧，补片 SHA256 " + replacementSha + "。" +
        (window.anchors?.length ? "手标声画对齐（补片→底片）" +
          window.anchors.map(pair => pair.source + "→" + (start + pair.target)).join("、") + "。" : "") +
        "已核对区间内 " + length + " 帧和其余 " + (count - length) + " 帧。" +
        (source.audio.length ? "原片音轨已逐样本核对" : "原片无音轨，候选仍静音"),
    };
  } catch (e) {
    return { ok: false, totalDurationSec, replacedDurationSec: 0,
      message: e instanceof Error ? e.message : "局部补拍失败，未保存候选。" };
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true });
  }
}
