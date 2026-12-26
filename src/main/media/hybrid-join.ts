import { joinSamples, soundLevels, type JoinClock, type JoinProbe } from "../../shared/hybrid-join";
import type { Shot } from "../../shared/types/domain";
import { BASE_FFMPEG } from "./ffmpeg-presets";
import { runMediaBinaryBuffer } from "./ffmpeg-locator";

export async function measureJoin(bin: string, file: string, clock: JoinClock, a: Shot, b: Shot,
  portrait: boolean): Promise<JoinProbe | undefined> {
  const width = portrait ? 54 : 96, height = portrait ? 96 : 54;
  const stride = width*height*3;
  const args = [...BASE_FFMPEG, "-v", "error", "-i", file, "-t", "4.5"];
  try {
    const {stdout} = await runMediaBinaryBuffer(bin, [...args, "-an", "-vf",
      "fps=30,scale="+width+":"+height+":flags=area", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"],
      {maxBytes: stride * 140, timeoutMs: 14000});
    const count = stdout.length / stride;
    if (!Number.isInteger(count) || Math.abs(count/30 - clock.durationSec) > .08) return;
    const frames = joinSamples(clock, count).map(index => ({
      at: index/30, rgb: new Uint8Array(stdout.subarray(index*stride, (index+1)*stride)),
    }));
    if (frames.length !== 4) return;
    const audio = await runMediaBinaryBuffer(bin, [...args, "-vn", "-ac", "1", "-ar", "12000", "-f", "s16le", "pipe:1"],
      {maxBytes: 112000, timeoutMs: 10000}).catch(() => undefined);
    const sound = audio && audio.stdout.length % 2 === 0 ?
      soundLevels(new Int16Array(Uint8Array.from(audio.stdout).buffer)) : undefined;
    const notes: string[] = [];
    if (a.cameraMove === "缓推" && b.cameraMove === "缓推" ||
        [a,b].some(s => s.cameraMove === "缓推" && (s.reframe?.zoom ?? 1) > 1))
      notes.push("存在连续推镜或推镜叠裁放。对照原素材，检查是否重复推进。");
    if (a.spatialBlocking || b.spatialBlocking)
      notes.push("有空间调度。分别检查本地预演的门轴、遮挡与本次渲染的前后层序。");
    if ((a.frameCadence ?? "native") !== (b.frameCadence ?? "native"))
      notes.push("抽帧节奏有切换，请排除不必要的停顿。");
    if (a.preservedNativeAudio || b.preservedNativeAudio)
      notes.push("含保留声源。对照动作接触时刻，检查原声是否被新片叠响或截断。");
    if (a.audioJcutSec) notes.push("声音错位设定 " + a.audioJcutSec + " 秒，需按实际听感复核声音先行或延续。");
    return {clock, width, height, frames, duration: count/30, notes,
      sound: sound && Math.abs(sound.length - count) <= 2 ? sound : undefined};
  } catch {
    // Decoding an optional measurement must never confer an approval or prevent ordinary playback.
    return;
  }
}
