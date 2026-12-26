import { open, rm, stat, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { printGlassLuma } from "../../shared/glass-sign";
import { atFrame, inkFrame, inkReading, type InkSample, type PaperInk } from "../../shared/paper-ink";
import { sha256FileSyncChunked } from "../storage/cas-file";
import { runMediaBinary } from "./ffmpeg-locator";
import { assertNeutralComposite } from "./ink-comparison";
import { inspectLockedVideo } from "./locked-tail-video";

const local = ["-protocol_whitelist", "file"];
const common = ["-nostdin", "-n", "-v", "error", "-xerror"];
const decode = ["-map", "0:v:0", "-frames:v", "241", "-fps_mode", "passthrough",
  "-c:v", "rawvideo", "-threads", "1", "-pix_fmt", "yuv420p"];

async function plane(file: FileHandle, pixels: Buffer, offset: number, write: boolean) {
  for (let i = 0; i < pixels.length;) {
    const n = write
      ? (await file.write(pixels, i, pixels.length - i, offset + i)).bytesWritten
      : (await file.read(pixels, i, pixels.length - i, offset + i)).bytesRead;
    if (!n) throw Error("无法完整读写店标亮度层。");
    i += n;
  }
}

async function soundPackets(probe: string, file: string) {
  const result = await runMediaBinary(probe, ["-v", "error", ...local, "-select_streams", "a",
    "-show_packets", "-show_data_hash", "sha256", "-show_entries", "packet=stream_index,pts_time,data_hash",
    "-of", "json", file]);
  const data = JSON.parse(result.stdout) as { packets?: { stream_index: number; pts_time: string; data_hash: string }[] };
  const tracks = new Map<number, { time: number; hash: string }[]>();
  for (const p of data.packets ?? []) {
    if (!Number.isFinite(Number(p.pts_time)) || !/^SHA256:[a-f0-9]{64}$/i.test(p.data_hash))
      throw Error("无法核对原声音频包。");
    const track = tracks.get(p.stream_index) ?? [];
    track.push({ time: Number(p.pts_time), hash: p.data_hash });
    tracks.set(p.stream_index, track);
  }
  return [...tracks.values()];
}

// The caller has already validated the source, its protection, frame count and dimensions.
// Scratch files are bounded by the same 124,416,000-pixel limit as paper compositing.
export async function renderGlassSign(input: {
  ffmpegPath: string; ffprobePath: string; source: string; out: string; colors: string[];
  p: PaperInk; texture: Uint8Array; fullRange: boolean;
}) {
  const { ffmpegPath, ffprobePath, source, out, colors, p, texture, fullRange } = input;
  const { width, height, count, keys, glass } = p;
  if (!glass || p.readFrame !== undefined || keys.some(k =>
    k.mask.length !== 4 || !k.page || (k.reveal ?? 100) !== 100)) {
    throw Error("店标合成须保留原速、完整标识和两组遮挡标记。");
  }
  const raw = path.join(path.dirname(out), "glass.yuv");
  await runMediaBinary(ffmpegPath, [...common, ...local, "-i", source, ...decode, "-f", "rawvideo", raw]);
  const planeSize = width * height;
  const stride = planeSize * 3 / 2;
  if ((await stat(raw)).size !== count * stride) throw Error("底片实际帧数与标记不符。");

  const encode = (dest:string) => runMediaBinary(ffmpegPath, [...common, ...local, "-f", "rawvideo", "-pixel_format", "yuv420p",
    "-video_size", width + "x" + height, "-framerate", "24", "-i", raw, ...local, "-i", source,
    "-map", "0:v:0", "-map", "1:a?", "-c:a", "copy", "-c:v", "libx264", "-threads", "2",
    "-preset", "veryfast", "-qp", "0", "-pix_fmt", "yuv420p", ...colors, dest]);
  // Before touching any luma samples, re-encode the untouched plate through
  // the same raw-video path. A transparent glass mark must have zero effect.
  const control = path.join(path.dirname(out), "glass-blank.mp4");
  await encode(control);
  const info = await inspectLockedVideo(ffprobePath, control, true);
  if (info.width !== width || info.height !== height) throw Error("店标空回贴的画幅发生变化。");
  await assertNeutralComposite(ffmpegPath, source, control, Array.from({length:count}, (_,i)=>i));
  await rm(control);

  const samples = new Map<number, InkSample>();
  const file = await open(raw, "r+");
  try {
    const y = Buffer.alloc(planeSize);
    for (let n = keys[0]!.frame; n <= keys.at(-1)!.frame; n++) {
      const k = atFrame(keys, n)!;
      const sample = { visible: false, occluded: false };
      const mask = inkFrame(k, texture, width, height, sample, 1);
      samples.set(n, sample);
      if (!sample.visible) continue;
      await plane(file, y, n * stride, false);
      sample.visible = printGlassLuma(y, mask, glass, fullRange) > 0;
      if (sample.visible) await plane(file, y, n * stride, true);
    }
  } finally {
    await file.close();
  }
  if (![...samples.values()].some(s => s.visible))
    throw Error("店标被遮挡或底片明暗使字形无法显现，请重新核对。");

  await encode(out);
  const decoded = await runMediaBinary(ffmpegPath, [...common, ...local, "-i", out, ...decode,
    "-f", "hash", "-hash", "sha256", "-"]);
  const digest = decoded.stdout.trim().match(/^SHA256=([a-f0-9]{64})$/i)?.[1]?.toLowerCase();
  if (!digest || digest !== sha256FileSyncChunked(raw))
    throw Error("复解码画面与局部合成不一致，未保存。");

  const original = await soundPackets(ffprobePath, source);
  const remuxed = await soundPackets(ffprobePath, out);
  if (original.length !== remuxed.length || original.some((track, i) =>
    track.length !== remuxed[i]?.length || track.some((packet, j) => {
      const after = remuxed[i]?.[j];
      return !after || after.hash !== packet.hash || Math.abs(after.time - packet.time) > 0.001;
    }))) throw Error("原声内容或时点不一致，未保存。");

  return inkReading(keys, Array.from({ length: count }, (_, i) => i), p.text, samples);
}
