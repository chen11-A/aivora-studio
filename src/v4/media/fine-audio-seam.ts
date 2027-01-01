import { lstat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { probeMedia } from "./probe";
import { frameTicks, LOCAL_INPUT_OPTIONS, MEDIA_AUDIO_SAMPLE_RATE as rate,
  MEDIA_TICKS_PER_SECOND as tps, runMediaBuffer, sampleCeil } from "./process";
import type { MediaTools } from "./types";

const binMs = 10;
const binBytes = rate * binMs / 1000 * 4; // stereo signed 16-bit PCM, 10 ms
const quietDb = -70;

export interface SeamSide {
  state: "measured" | "no-track" | "incomplete" | "too-short";
  /** Measurements run from the cut into this shot (backward for the first shot). */
  edgeDbfs: number | null;
  quietMs: number | null;
  activityDistanceMs: number | null;
}

function unknown(state: Exclude<SeamSide["state"], "measured">): SeamSide {
  return {state, edgeDbfs:null, quietMs:null, activityDistanceMs:null};
}

function levelsAtCut(pcm: Buffer, previous: boolean): number[] {
  const result: number[] = [];
  // Combine channel powers rather than averaging samples. Opposed stereo
  // channels must not appear silent. Discard any partial bin far from the cut.
  for (let i = 0; i + binBytes <= pcm.length; i += binBytes) {
    const start = previous ? pcm.length - i - binBytes : i;
    let sum = 0;
    for (let j = start; j < start + binBytes; j += 2) sum += pcm.readInt16LE(j) ** 2;
    result.push(10 * Math.log10(Math.max(1e-12, sum / (binBytes / 2) / 32768 ** 2)));
  }
  return result;
}

function analyze(pcm: Buffer, previous: boolean): SeamSide {
  const levels = levelsAtCut(pcm, previous);
  if (levels.length < 20) return unknown("too-short");
  const sorted = [...levels].sort((a, b) => a - b);
  const floor = sorted[Math.floor(levels.length * .1)]!;
  const high = sorted[Math.floor(levels.length * .95)]!;
  const threshold = Math.max(-46, floor + 9, high - 24);
  // Ignore single clicks. Use the nearest sustained event, not the first
  // event in the source, since a shot can contain more than one phrase.
  let active: number | null = null;
  for (let i = 0; i + 12 <= levels.length; i++) {
    if (levels[i]! >= threshold &&
        levels.slice(i, i + 12).filter(level => level >= threshold).length >= 8) {
      active = i * binMs;
      break;
    }
  }
  const firstSignal = levels.findIndex(level => level > quietDb);
  const edgePower = levels.slice(0, 4).reduce((sum, db) => sum + 10 ** (db / 10), 0) / 4;
  return {
    state: "measured",
    edgeDbfs: Math.round(100 * Math.log10(edgePower)) / 10,
    quietMs: (firstSignal < 0 ? levels.length : firstSignal) * binMs,
    activityDistanceMs: active,
  };
}

async function readSide(tools: MediaTools, path: string, duration: number, previous: boolean) {
  if (!isAbsolute(path) || !Number.isSafeInteger(duration) || duration <= 0 || duration > 60 * tps ||
      !(await lstat(path)).isFile()) throw Error("声音接缝仅核对一分钟以内的本地视频。");
  const {video, audio, durationTick} = await probeMedia(path, tools);
  if (!video || duration > durationTick || duration % frameTicks(video.frameRate))
    throw Error("声音接缝需要按实际视频帧裁切的区间。");
  if (!audio) return unknown("no-track");
  // Neither AAC padding after the picture nor an uncovered audio range can
  // establish silence at the cut. Respect both streams' presentation times.
  const offset = audio.startTick - video.startTick;
  if (offset > 0 || audio.durationTick + offset < duration) return unknown("incomplete");
  const start = sampleCeil(-offset);
  const end = sampleCeil(duration - offset);
  const bytes = (end - start) * 4;
  const pcm = await runMediaBuffer(tools.ffmpegPath, [
    "-hide_banner", "-nostdin", "-v", "error", "-xerror", ...LOCAL_INPUT_OPTIONS,
    "-i", path, "-map", "0:" + audio.streamIndex, "-vn",
    "-af", "asetpts=PTS-STARTPTS,aresample=" + rate + ":async=1:first_pts=0," +
      "atrim=start_sample=" + start + ":end_sample=" + end,
    "-ac", "2", "-ar", String(rate), "-c:a", "pcm_s16le", "-f", "s16le", "pipe:1",
  ], undefined, bytes);
  return pcm.length === bytes ? analyze(pcm, previous) : unknown("incomplete");
}

/** Local, advisory only. Callers bind the two authorized files to the current
 * selection and check their hashes before and after this operation. */
export async function inspectAudioSeam(tools: MediaTools, previous: string, current: string,
  previousDurationTick: number, currentDurationTick: number) {
  const left = await readSide(tools, previous, previousDurationTick, true);
  const right = await readSide(tools, current, currentDurationTick, false);
  const notes: string[] = [];
  for (const [side, title] of [[left, "前镜"], [right, "本镜"]] as const) {
    if (side.state === "no-track") notes.push(title + "没有原声音轨，无法核对接缝。");
    if (side.state === "incomplete") notes.push(title + "的原声未覆盖画面区间，需复核声画起止点。");
    if (side.state === "too-short") notes.push(title + "不足 200 毫秒，无法可靠测量接缝。");
    if (side.activityDistanceMs !== null && side.activityDistanceMs < 60) {
      notes.push(title + "持续有声段距剪点约 " + side.activityDistanceMs +
        " 毫秒。请听清" + (side === left ? "尾字或余响" : "起音") + "再决定是否缩剪。");
    }
    if (side.quietMs !== null && side.quietMs >= 30)
      notes.push(title + (side === left ? "末尾" : "开头") + "约 " + side.quietMs + " 毫秒接近静音，建议连听两侧底声。");
  }
  if (left.edgeDbfs !== null && right.edgeDbfs !== null) {
    const difference = Math.abs(left.edgeDbfs - right.edgeDbfs);
    if (difference >= 8 && Math.max(left.edgeDbfs, right.edgeDbfs) > quietDb) {
      // Don't turn a digital zero or quantization noise into a huge dB claim.
      const change = Math.min(left.edgeDbfs, right.edgeDbfs) <= quietDb ?
        "电平变化明显" : "均方根电平相差约 " + Math.round(difference) + " dB";
      notes.push("剪点两侧各 40 毫秒的" + change + "，请检查底声突变或有意停顿。");
    }
  }
  if (left.activityDistanceMs !== null && right.activityDistanceMs !== null)
    notes.push("两侧持续有声段相隔约 " + (left.activityDistanceMs + right.activityDistanceMs) + " 毫秒。");
  if (left.state === "measured" && right.state === "measured")
    notes.push("接缝按 10 毫秒能量估计，可能包含音乐或环境声，不能确定对白。原声未改，整片响度请看导出质检。");
  return {notes, previous:left, current:right};
}
