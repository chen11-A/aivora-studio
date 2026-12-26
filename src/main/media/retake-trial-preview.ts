import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import {
  isAudioMediaPath, isVideoMediaPath, resolveActivePreservedNativeAudio, resolveEffectiveSpeechTake,
  resolveShotTrimWindow,
} from "../../shared/media-selection";
import type { RetakeChoice, RetakeCue, RetakePlan } from "../../shared/retake-window";
import type { ProjectWorkspace, Shot } from "../../shared/types/domain";
import { sha256FileSyncChunked } from "../storage/cas-file";
import { resolveShotAudioContract } from "./audio-contract";
import { runMediaBinary } from "./ffmpeg-locator";
import { AUDIO_ENC } from "./ffmpeg-presets";
import { frameBoundary, localVideo, readFrameClock } from "./frame-clock";
import { resolveConfinedMediaPath } from "./media-protocol";
import { resolveEffectiveAudioDurationSec, type ProbedMediaInfo } from "./stream-duration";

type Tools = { ffmpeg: string; ffprobe: string };
type Source = Awaited<ReturnType<typeof readFrameClock>>;
const flags = ["-v", "error", "-nostdin", "-xerror"];
const timeout = { timeoutMs: 90_000 };
const localAudio = ["-protocol_whitelist", "file", "-format_whitelist", "mov,matroska,webm,wav,mp3,flac,ogg,aac"];

// The trial is a shot cut, not an episode mix. Never fabricate a frame to fill
// a longer dialogue or inherit an unreviewed retime by truncating the source.
export function previewCut(shot: Shot, source: Pick<Source, "fps" | "count">, from: number, to: number) {
  const cut = resolveShotTrimWindow(shot);
  if (cut.playbackRate !== 1 || cut.freezeTailSec > 0)
    throw Error("本镜有变速或定格，不能生成同长原速试排。现有剪辑未改。");
  const start = frameBoundary(cut.trimInSec, source.fps), end = frameBoundary(cut.trimOutSec, source.fps);
  const left = frameBoundary(from, source.fps), right = frameBoundary(to, source.fps);
  if (end > source.count || left < start || right > end || right <= left)
    throw Error("目标必须在实际裁后画面内，不能依靠补帧或定格。");
  if (left === start && right === end) throw Error("本镜没有保留的邻帧，请缩小补拍范围或手动复核整版。");
  return { start, end, duration: (end - start) / source.fps };
}

async function fingerprint(bin: string, file: string) {
  const result = await runMediaBinary(bin, [...flags, ...localVideo, "-i", file, "-vn", "-map", "0:a:0",
    "-c:a", "pcm_f32le", "-f", "hash", "-hash", "sha256", "-"], timeout);
  if (!/^SHA256=[0-9a-f]{64}$/i.test(result.stdout.trim())) throw Error("无法核对试排声音。");
  return result.stdout.trim();
}

type Layer = {
  file: string; label: string; from: number; to?: number | null; delay: number; gain: number; speech?: boolean;
};

type SoundSpan = { from: number; to: number };

// All points are frame starts on the *base* clock. Only a real decoded sample
// span can support a point, never adelay, apad, or a longer container duration.
export function checkTrialCues(cues: RetakeCue[], spans: SoundSpan[], cutStart: number, fps: number,
  crossShot: boolean) {
  if (cues.length && crossShot) throw Error("相邻镜头有声音先行或延续，单镜无法锁声点。请在整场核对。");
  for (const cue of cues) {
    const time = (cue.baseFrame - 1 - cutStart) / fps;
    if (!spans.some(span => time >= span.from && time < span.to))
      throw Error("底片第 " + cue.baseFrame + " 帧没有启用声源覆盖。请核对声源长度、裁点和延迟。");
  }
}

export function needsSceneSoundCheck(shot: Shot, shots: Shot[]) {
  const ordered = shots.filter(s => s.episodeId === shot.episodeId).sort((a,b) => a.orderIndex - b.orderIndex);
  const i = ordered.findIndex(s => s.id === shot.id);
  return i < 0 || ordered.slice(Math.max(0,i-1), i+2).some(s => (s.audioJcutSec ?? 0) !== 0);
}

// Render one and only one reference track for both variants. No alternate
// take can supply sound, including when the selected source is silent.
export async function trialSound(tools: Tools, dir: string, ws: ProjectWorkspace, shot: Shot,
  base: string, source: Source, duration: number) {
  const { take: speech, status } = resolveEffectiveSpeechTake(shot, ws.takes, ws.assets);
  const preserved = shot.audioMode === "tts_dub" ? null : resolveActivePreservedNativeAudio(shot, !!speech);
  if (status.state === "stale" || speech?.rejected) throw Error("配音或保留声源已失效，请在本镜重新核对。");
  if (shot.selectedSpeechTakeId && shot.audioMode !== "native_dialogue" && status.state === "missing")
    throw Error("本镜已选配音缺失，请核对后再试排。");
  const embedded = shot.nativeAudioEnabled !== false && source.audio.length === 1;
  const mode = resolveShotAudioContract({ audioMode: shot.audioMode, hasClipAudio: embedded || !!preserved,
    hasSpeechTake: !!speech, hasPreservedAmbient: !!preserved });
  const checks: Array<() => void> = [];
  function asset(src: { mediaPath: string; mediaSha256: string | null }) {
    const file = resolveConfinedMediaPath(ws.dirPath, src.mediaPath);
    if (!file || !(isAudioMediaPath(src.mediaPath) || isVideoMediaPath(src.mediaPath)))
      throw Error("本镜启用的声源缺失，不能用补片声替代。");
    const verify = () => {
      if (resolveConfinedMediaPath(ws.dirPath, src.mediaPath) !== file ||
          sha256FileSyncChunked(file) !== src.mediaSha256?.toLowerCase())
        throw Error("本镜声源变更或缺少可信摘要，请重新核对。");
    };
    verify();
    checks.push(verify);
    return file;
  }
  const layers: Layer[] = [];
  if (mode !== "silent_tts") {
    const gain = mode === "env_plus_tts" ? -10 : 0;
    if (preserved) {
      if (preserved.playbackRate !== 1 || preserved.offsetSec >= duration)
        throw Error("保留声源已变速或超出本镜，请复核原声时点。");
      layers.push({ file: asset(preserved), label: "保留原声 " +
        (preserved.sourceVersionNumber ? "V" + preserved.sourceVersionNumber : preserved.mediaSha256.slice(0, 8)),
        from: preserved.trimInSec, to: preserved.trimOutSec, delay: preserved.offsetSec, gain: gain + preserved.gainDb });
    } else if (embedded) {
      const cut = resolveShotTrimWindow(shot);
      layers.push({ file: base, label: "底片原声", from: cut.trimInSec, to: cut.trimOutSec, delay: 0, gain });
    }
  }
  if (speech && mode !== "native_audio") {
    layers.push({ file: asset(speech), label: "配音 V" + speech.versionNumber, from: shot.speechOffsetSec ?? 0,
      to: shot.speechTrimEndSec, delay: 0, gain: 0, speech: true });
  }
  const verify = () => checks.forEach(check => check());
  const spans: SoundSpan[] = [];
  if (!layers.length) return { label: "本镜无启用声轨，静音试排", file: null, hash: null, verify, spans };
  const args: string[] = [], filters: string[] = [];
  for (const [index, layer] of layers.entries()) {
    const { stdout } = await runMediaBinary(tools.ffprobe, ["-v", "error", ...localAudio,
      "-show_streams", "-show_format", "-of", "json", layer.file], timeout);
    const info = JSON.parse(stdout) as ProbedMediaInfo;
    const length = resolveEffectiveAudioDurationSec(info);
    const stream = info.streams?.find(s => s.codec_type === "audio") as { start_time?: string } | undefined;
    if (!length || !stream ||
        Math.min(length, layer.to ?? Infinity) <= layer.from)
      throw Error(layer.label + "没有有效的可听范围，请复核声源。");
    if (layer.speech && Math.min(length, layer.to ?? Infinity) - layer.from > duration + .05)
      throw Error("配音会延长本镜，原速试排不能用定格凑时或截断对白。");
    const origin = Number((info.format as { start_time?: string } | undefined)?.start_time ?? 0);
    const gap = Math.max(0, Number(stream.start_time ?? origin) - origin - layer.from);
    const delay = Math.round((layer.delay + gap) * 48000);
    const from = delay / 48000;
    if (!Number.isFinite(from) || from >= duration) throw Error(layer.label + "的起点无法对齐本镜。");
    const end = Math.min(layer.to ?? Infinity, layer.from + gap + duration - from);
    const pcm = path.join(dir, "layer-" + index + ".f32");
    await runMediaBinary(tools.ffmpeg, [...flags, ...localAudio, "-i", layer.file, "-map", "0:a:0", "-vn",
      "-af", "atrim=start=" + layer.from + ":end=" + end + ",asetpts=PTS-STARTPTS",
      "-ar", "48000", "-ac", "2", "-c:a", "pcm_f32le", "-f", "f32le", "-n", pcm], timeout);
    const samples = (await stat(pcm)).size / 8;
    if (!Number.isSafeInteger(samples) || !samples) throw Error(layer.label + "裁后没有可核实的声音样本。");
    spans.push({ from, to: Math.min(duration, (delay + samples) / 48000) });
    args.push("-protocol_whitelist", "file", "-f", "f32le", "-ar", "48000", "-ac", "2", "-i", pcm);
    filters.push("[" + index + ":a:0]adelay=" + delay + "S|" + delay + "S" +
      ",volume=" + layer.gain + "dB,apad=whole_dur=" + duration + "[a" + index + "]");
  }
  const mix = layers.length === 2 ? "[a0][a1]amix=inputs=2:normalize=0" : "[a0]anull";
  const file = path.join(dir, "common.m4a");
  await runMediaBinary(tools.ffmpeg, [...flags, ...args, "-filter_complex", [...filters, mix + "[audio]"].join(";"),
    "-map", "[audio]", "-t", String(duration), ...AUDIO_ENC, "-n", file], timeout);
  return { label: layers.map(layer => layer.label).join(" + "), file, hash: await fingerprint(tools.ffmpeg, file), verify, spans };
}

export async function trialVideo(tools: Tools, dir: string, index: number, base: string, file: string,
  cut: ReturnType<typeof previewCut>, sound: Awaited<ReturnType<typeof trialSound>>,
  choice: RetakeChoice, plan: RetakePlan) {
  const { length, fps } = choice;
  const left = choice.targetFirst - 1, offset = plan.window.first - 1;
  const slices: string[] = [];
  function segment(input: number, start: number, end: number) {
    if (start >= end) return;
    slices.push("[" + input + ":v:0]trim=start_frame=" + start + ":end_frame=" + end +
      ",setsar=1,settb=1/" + fps + ",setpts=N[p" + slices.length + "]");
  }
  segment(0, cut.start, left);
  segment(1, offset, offset + length);
  segment(0, left + length, cut.end);
  const join = slices.map((_, i) => "[p" + i + "]").join("") + "concat=n=" + slices.length +
    ":v=1:a=0,settb=1/" + fps + ",setpts=N,scale=640:640:force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1[out]";
  const out = path.join(dir, "trial-" + index + ".mp4");
  await runMediaBinary(tools.ffmpeg, [...flags, ...localVideo, "-i", base, ...localVideo, "-i", file,
    ...(sound.file ? [...localVideo, "-i", sound.file] : []), "-filter_complex_threads", "1",
    "-filter_complex", [...slices, join].join(";"), "-map", "[out]",
    ...(sound.file ? ["-map", "2:a:0", "-c:a", "copy"] : ["-an"]),
    "-c:v", "libx264", "-threads:v", "2", "-pix_fmt", "yuv420p", "-r", String(fps),
    "-preset", "veryfast", "-crf", "19", "-n", out], timeout);
  const actual = await readFrameClock(tools.ffprobe, out);
  if (actual.count !== cut.end - cut.start || actual.fps !== fps ||
      actual.audio.length !== Number(!!sound.file) || (sound.file && await fingerprint(tools.ffmpeg, out) !== sound.hash))
    throw Error("试排长度、帧率或同声核对失败，请重新选片。");
  if ((await stat(out)).size > 16 * 1024 * 1024) throw Error("单条试排超过 16 MB，请手动核对选窗。");
  return "data:video/mp4;base64," + (await readFile(out)).toString("base64");
}
