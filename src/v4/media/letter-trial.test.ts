import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { compileTimeline } from "../timeline";
import { exportMp4, type LetterTrial, type MediaRenderPlan, type MediaTools } from "./index";
import { letterTrialSpan, videoFilter, type Source } from "./video-render";

const trial: LetterTrial = {
  clipId: "letter", first: 0, last: 119, sourceStart: 71, sourceStable: 101,
  outputStart: 99, outputStable: 120, outputFrames: 150,
};
const plan = compileTimeline({
  version: 1, frameRate: { num: 30, den: 1 }, width: 32, height: 32, audioMode: "native",
  tracks: [{ id: "v", kind: "video", clips: [
    { id: "before", assetId: "a", sourceInTick: 1200000, sourceOutTick: 1320000, timelineStartTick: 0 },
    { id: "letter", shotId: "18", assetId: "a", sourceInTick: 0, sourceOutTick: 1200000, timelineStartTick: 120000 },
    { id: "after", assetId: "a", sourceInTick: 1320000, sourceOutTick: 1440000, timelineStartTick: 1320000 },
  ] }],
});
const source: Source = {
  path: "marker.mov",
  probe: { kind: "video", container: "mov", durationTick: 1440000, video: {
    streamIndex: 0, width: 32, height: 32, frameRate: { num: 24, den: 1 },
    frameCount: 144, constantFrameRate: true, startTick: 0,
  } },
};

function graph(patch: Partial<LetterTrial>, p: MediaRenderPlan = plan) {
  const options = { ...trial, ...patch };
  const span = letterTrialSpan(p, options);
  return videoFilter(1, source, span, p, options);
}

describe("纸边节拍对照导出", () => {
  it("拒绝越界、倒序和超速的触纸标记",()=>{
    for(const touch of [{source:0,output:1},{source:72,output:11},{source:5,output:99},{source:12.1,output:11},
      {source:10,output:0},{source:55,output:6}])expect(()=>graph({touch})).toThrow();
  });
  it("起画偏移仅限触纸之前，按剩余接近段核速，仍绑定原源窗", () => {
    const touch = { source: 12, output: 11 };
    expect(graph({ leadInOffset: 0 })).toBe(graph({}));
    expect(graph({ touch, leadInOffset: 0 })).toBe(graph({ touch }));
    expect(() => graph({ leadInOffset: 1 })).toThrow(/触纸/);
    for (const leadInOffset of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])
      expect(() => graph({ touch, leadInOffset })).toThrow(/整数/);
    for (const leadInOffset of [12, 13])
      expect(() => graph({ touch, leadInOffset })).toThrow(/触纸/);
    // Five remaining source frames in eleven output frames are within range, four are too slow.
    expect(graph({ touch, leadInOffset: 7 })).toContain("trim=start_frame=7:end_frame=120");
    expect(() => graph({ touch, leadInOffset: 8 })).toThrow(/速度/);
    expect(() => graph({ touch: { source: 20, output: 11 }, leadInOffset: 2 })).toThrow(/速度/);
    const moved = { ...plan, videoSpans: plan.videoSpans.map(s => s.clipId === "letter"
      ? { ...s, sourceInTick: 120000, sourceOutTick: 1320000 } : s) };
    const patch = { first: 12, last: 131, touch, leadInOffset: 5 };
    expect(graph(patch, moved)).toContain("trim=start_frame=17:end_frame=132");
    expect(() => graph({ ...patch, first: 17 }, moved)).toThrow(/源帧范围/);
    expect(() => graph({ ...patch, last: 130 }, moved)).toThrow(/源帧范围/);
  });
  it("拒绝过期源窗、时长、非整数和倒序或重叠的锚点", () => {
    expect(() => graph({ first: 1, last: 120 })).toThrow(/源帧范围/);
    expect(() => graph({ last: 118 })).toThrow(/源帧范围/);
    expect(() => graph({ outputFrames: 151 })).toThrow(/时长/);
    for (const patch of [{ first: -1 }, { sourceStart: 0.5 }, { outputStable: NaN }, { outputStart: Infinity }]) {
      expect(() => graph(patch)).toThrow(/整数/);
    }
    for (const patch of [{ sourceStart: 0 }, { sourceStable: 71 }, { sourceStable: 119 },
      { outputStart: 0 }, { outputStable: 98 }, { outputStable: 149 }]) {
      expect(() => graph(patch)).toThrow(/严格递增/);
    }
  });

  it("仅允许唯一原速单段，拒绝任一侧叠化", () => {
    const [prev, selected, next] = plan.videoSpans;
    expect(() => graph({ clipId: "removed" })).toThrow(/单段/);
    for (const other of [{ clipId: "letter" }, { shotId: "18" }, { originClipId: "letter" }]) {
      expect(() => graph({}, { ...plan, videoSpans: [prev!, selected!, { ...next!, ...other }] })).toThrow(/单段/);
    }
    for (const retime of [{ kind: "speed", num: 2, den: 1 }, { kind: "hold", outputFrames: 150 }] as const) {
      expect(() => graph({}, { ...plan, videoSpans: [prev!, { ...selected!, retime }, next!] })).toThrow(/原速/);
    }
    for (const [leftClipId, rightClipId] of [["before", "letter"], ["letter", "after"]] as const) {
      expect(() => graph({}, { ...plan, transitions: [{ kind: "dissolve", leftClipId, rightClipId,
        frames: 2, startFrame: 13, endFrame: 15, sourceInTick: 0 }] })).toThrow(/叠化/);
    }
  });

  it("按源与输出各自时基限制三段速度，含 0.5 倍、2 倍和非零入点", () => {
    // 38/24 ÷ 95/30 = 0.5, 40/24 ÷ 25/30 = 2.
    const limits = { sourceStart: 38, outputStart: 95, sourceStable: 78, outputStable: 120 };
    expect(graph(limits)).toContain("fps=30/1:round=up");
    expect(() => graph({ ...limits, outputStart: 96 })).toThrow(/速度/);
    // 30/18 is below 2 in frame counts, but above 2 in elapsed time.
    expect(() => graph({ outputStable: 117 })).toThrow(/速度/);
    expect(() => graph({ sourceStable: 109, outputStart: 90 })).toThrow(/速度/);
    const moved = { ...plan, videoSpans: plan.videoSpans.map(s => s.clipId === "letter"
      ? { ...s, sourceInTick: 120000, sourceOutTick: 1320000 } : s) };
    expect(graph({ first: 12, last: 131 }, moved)).toContain("trim=start_frame=12:end_frame=132");
    expect(() => graph({}, moved)).toThrow(/源帧范围/);
  });

  it("解码核对原片 0/71/101/119 帧落在本镜 0/99/120/149，邻镜与原声不挪动", async () => {
    const root = await mkdtemp(join(tmpdir(), "aivora-letter-trial-"));
    try {
      const input = join(root, "marker.mov"), original = join(root, "original.mp4"), output = join(root, "trial.mp4");
      // Each half of the image encodes one base-12 digit of the source frame index.
      ffmpeg(["-f", "lavfi", "-i", "nullsrc=s=32x32:r=24:d=6,geq=lum='20+18*if(lt(X,16),mod(N,12),floor(N/12))':cb=128:cr=128",
        "-f", "lavfi", "-i", "aevalsrc='if(between(n,142000,142239),0.4,0)':s=48000:d=6",
        "-c:v", "libx264", "-crf", "0", "-pix_fmt", "yuv420p", "-c:a", "pcm_f32le", input]);
      await exportMp4(plan, () => input, original, tools);
      const result = await exportMp4(plan, () => input, output, tools, undefined, { letterTrial: trial });
      expect(result.probe.video?.frameCount).toBe(180);
      expect(result.probe.durationTick).toBe(plan.totalTicks);
      const before = frameIds(original), after = frameIds(output);
      const normal = (n: number) => Math.floor(n * 24 / 30);
      expect(before.slice(15, 165)).toEqual(Array.from({ length: 150 }, (_, i) => normal(i)));
      expect(after.slice(0, 15)).toEqual(before.slice(0, 15));
      expect(after.slice(165)).toEqual(before.slice(165));
      const selected = after.slice(15, 165);
      expect([selected[0], selected[99], selected[120], selected[149]]).toEqual([0, 71, 101, 119]);
      // Independent inverse on the output grid, including the samples bracketing both anchors.
      expect(selected).toEqual(Array.from({ length: 150 }, (_, i) =>
        i < 99 ? Math.floor(i * 71 / 99) :
        i < 120 ? 71 + Math.floor((i - 99) * 30 / 21) :
        101 + Math.floor((i - 120) * 18 / 29)));
      const pcm = (path: string) => ffmpeg(["-i", path, "-map", "0:a", "-f", "s16le", "pipe:1"]);
      const control = pcm(original);
      expect(control.some(x => x !== 0)).toBe(true);
      expect(pcm(output).equals(control)).toBe(true);
      const marked=join(root,"touch.mp4");
      await exportMp4(plan,()=>input,marked,tools,undefined,{letterTrial:{...trial,touch:{source:12,output:11},sourceStable:102}});
      const afterMark=frameIds(marked).slice(15,165);
      expect([0,10,11,98,99,120,149].map(i=>afterMark[i])).toEqual([0,10,12,70,71,102,119]);
      expect(pcm(marked).equals(control)).toBe(true);
      const shifted = join(root, "later-opening.mp4");
      const comparison = await exportMp4(plan, () => input, shifted, tools, undefined, {
        letterTrial: { ...trial, touch: { source: 12, output: 11 }, sourceStable: 102, leadInOffset: 5 },
      });
      expect(comparison.probe.durationTick).toBe(plan.totalTicks);
      const decoded = frameIds(shifted);
      expect(decoded.slice(0, 15)).toEqual(before.slice(0, 15));
      expect(decoded.slice(15, 26)).toEqual(Array.from({ length: 11 }, (_, i) => 5 + Math.floor(i * 7 / 11)));
      expect(decoded.slice(26, 165)).toEqual(afterMark.slice(11));
      expect(decoded.slice(165)).toEqual(before.slice(165));
      expect(pcm(shifted).equals(control)).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 30000);
});

const tools: MediaTools = {
  ffmpegPath: process.env.AIVORA_FFMPEG_PATH || process.env.FFMPEG_PATH || "ffmpeg",
  ffprobePath: process.env.AIVORA_FFPROBE_PATH || process.env.FFPROBE_PATH || "ffprobe",
};
function ffmpeg(args: string[]): Buffer {
  const result = spawnSync(tools.ffmpegPath, ["-hide_banner", "-nostdin", "-v", "error",
    "-threads", "1", "-filter_threads", "1", ...args], { windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
  if (result.status !== 0) throw result.error ?? new Error(result.stderr.toString());
  return result.stdout;
}
function frameIds(path: string): number[] {
  const raw = ffmpeg(["-i", path, "-map", "0:v", "-fps_mode", "passthrough", "-pix_fmt", "yuv420p", "-f", "rawvideo", "pipe:1"]);
  const size = 32 * 32 * 3 / 2;
  expect(raw.length).toBe(180 * size);
  const digit = (index: number) => Math.round((raw[index]! - 20) / 18);
  return Array.from({ length: 180 }, (_, i) => digit(i * size + 264) + 12 * digit(i * size + 280));
}
