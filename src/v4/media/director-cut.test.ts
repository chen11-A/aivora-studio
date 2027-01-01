import { spawnSync } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  compileDirectorCut, directorCutFrameAt, renderDirectorCut,
  type DirectorCutInput, type DirectorCutSource, type DirectorVideoCut,
} from "./director-cut";
import { fingerprint } from "./process";
import type { MediaProbe, MediaTools } from "./types";

const tools: MediaTools = {
  ffmpegPath: process.env.AIVORA_FFMPEG_PATH || process.env.FFMPEG_PATH || "ffmpeg",
  ffprobePath: process.env.AIVORA_FFPROBE_PATH || process.env.FFPROBE_PATH || "ffprobe",
};
const src = (takeId: string, reactionOnly = false): DirectorCutSource => ({
  takeId, path: "private/" + takeId, sha256: takeId.repeat(64), sourceInTick: 0, sourceOutTick: 480000, reactionOnly,
});
const probe: MediaProbe = {
  kind: "video", container: "mov", durationTick: 480000,
  video: { streamIndex: 0, width: 64, height: 36, frameRate: { num: 24, den: 1 },
    constantFrameRate: true, frameCount: 48, startTick: 0 },
  audio: { streamIndex: 1, sampleRate: 48000, channels: 2, startTick: 0, durationTick: 480000 },
};
const crop = { x: 16, y: 8, width: 32, height: 18 };
const reaction = { source: 0, role: "reaction" as const, crop, reuseReason: "反应近景，不重放动作" };
const video: DirectorVideoCut[] = [
  { ...reaction, start: 4, end: 9 },
  { source: 1, start: 19, end: 37, role: "action", crop: { x: 8, y: 9, width: 48, height: 27, endY: 0 } },
  { ...reaction, start: 12, end: 19 },
  { source: 1, start: 4, end: 22, role: "dialogue", crop, reuseReason: "只见说话人，重叠部分须复核" },
];
const audio = [{ source: 1, start: 22, end: 48 }, { source: 1, start: 0, end: 22 }];
const request: DirectorCutInput = {
  sources: [src("a", true), src("b")], plan: { video, audio }, width: 64, height: 36,
  frameRate: { num: 30, den: 1 }, targetFrames: 60,
};
const compile = (update: Partial<DirectorCutInput> = {}, probes = [probe, probe]) =>
  compileDirectorCut({ ...request, ...update }, probes);
const change = (i: number, patch: Partial<DirectorVideoCut>) =>
  compile({ plan: { audio, video: video.map((v, j) => j === i ? { ...v, ...patch } : v) } });

describe("导演精剪源窗和原声", () => {
  it("24 转 30 仅在累计边界取整，保留每个反应来源和关键帧裁区，记录不含路径", () => {
    const m = compile();
    expect(m.video.map(c => [c.outputStartFrame, c.outputEndFrame])).toEqual([[0,7],[7,29],[29,38],[38,60]]);
    expect(m.audio.map(a => [a.sourceStartSample, a.sourceEndSample, a.outputStartSample, a.outputEndSample]))
      .toEqual([[44000,96000,0,52000],[0,44000,52000,96000]]);
    expect(directorCutFrameAt(m, 6)).toMatchObject({ takeId: "a", sourceFrame: 8, role: "reaction" });
    expect(directorCutFrameAt(m, 7)).toMatchObject({ takeId: "b", sourceFrame: 19, crop: { y: 9 } });
    expect(directorCutFrameAt(m, 28)).toMatchObject({ sourceFrame: 36, crop: { y: 0 } });
    expect(directorCutFrameAt(m, 38)).toMatchObject({ role: "dialogue", sourceFrame: 4 });
    expect(directorCutFrameAt(m, 59)).toMatchObject({ sourceFrame: 21 });
    expect(() => directorCutFrameAt(m, 60)).toThrow(/目标帧/);
    expect(m.reviewNotes.join(" ")).toMatch(/重用 3 个源帧/);
    expect(JSON.stringify(m)).not.toContain("private/");
    expect(JSON.parse(JSON.stringify(m))).toEqual(m);
  });

  it("拒绝假装两个来源、越界、非整数、变形取景和失效参考", () => {
    expect(() => compile({ sources: [src("a", true), { ...src("b"), sha256: src("a").sha256 }] })).toThrow(/重复来源/);
    expect(() => compile({ sources: [src("a", true), { ...src("b"), sourceInTick: 10000 }] })).toThrow(/源区间/);
    expect(() => change(1, { source: 3 })).toThrow(/素材序号/);
    expect(() => change(1, { start: 5.5 })).toThrow(/源帧/);
    expect(() => change(1, { end: 49 })).toThrow(/源帧/);
    for (const bad of [{ x: -1 }, { endY: 20 }, { width: 31 }, { height: 18.5 }, { x: 33 },
      { y: NaN }, { y: "0,split" as unknown as number }]) {
      expect(() => change(1, { crop: { ...crop, ...bad } })).toThrow(/取景/);
    }
    expect(() => compile({ targetFrames: 59 })).toThrow(/时长/);
    expect(() => compile({ width: 65 })).toThrow(/尺寸/);
  });

  it("相邻镜不能取整段、借声、回跳或把重复动作改称对白", () => {
    expect(() => change(0, { role: "action" })).toThrow(/反应/);
    expect(() => change(0, { reuseReason: undefined })).toThrow(/反应/);
    expect(() => change(0, { crop: undefined })).toThrow(/反应/);
    expect(() => change(0, { end: 29 })).toThrow(/一半/);
    expect(() => change(2, { start: 0, end: 7 })).toThrow(/回跳/);
    expect(() => change(3, { role: "action" })).toThrow(/回跳/);
    expect(() => change(3, { reuseReason: undefined })).toThrow(/回跳/);
    expect(() => change(3, { start: 9, end: 27 })).toThrow(/回跳/);
    expect(() => change(3, { crop: video[1]!.crop })).toThrow(/回跳/);
    expect(() => compile({ plan: { video, audio: [{ source: 0, start: 0, end: 48 }] } })).toThrow(/声音/);
  });

  it("对白必须对齐实际画面，不能补静音或重复声音", () => {
    expect(() => compile({ plan: { video, audio: [{ source: 1, start: 0, end: 48 }] } })).toThrow(/同期/);
    expect(() => compile({ plan: { video, audio: [audio[0]!, audio[0]!] } })).toThrow(/重复/);
    expect(() => compile({ plan: { video, audio: [audio[0]!] } })).toThrow(/静音/);
    expect(() => compile({}, [probe, { ...probe, audio: undefined }])).toThrow(/音轨/);
    expect(() => compile({}, [probe, { ...probe, audio: { ...probe.audio!, startTick: 50 } }])).toThrow(/覆盖/);
  });

  it("真实解码交叉取景每帧、独立声点、原片摘要与不可覆盖发布", async () => {
    const dir = await mkdtemp(join(tmpdir(), "aivora-director-cut-"));
    try {
      const sources: DirectorCutSource[] = [];
      for (const [i, source] of request.sources.entries()) {
        const path = join(dir, source.takeId + ".mov");
        // Each half stores one digit of source index plus frame number.
        const n = "N+" + (i * 48);
        ffmpeg(["-f", "lavfi", "-i", "nullsrc=s=64x36:r=24:d=2,geq=lum='20+21*if(lt(X,32),mod(" +
          n + ",10),floor((" + n + ")/10))':cb=128:cr=128",
        "-f", "lavfi", "-i", "aevalsrc='if(between(n,10000,10239)+between(n,62000,62239),0.4,0)':s=48000:d=2",
        "-c:v", "libx264", "-crf", "0", "-pix_fmt", "yuv420p", "-c:a", "pcm_f32le", path]);
        sources.push({ ...source, path, sha256: (await fingerprint(path)).sha256 });
      }
      const outputPath = join(dir, "candidate.mp4");
      const args = { ...request, sources, outputPath, tools };
      await expect(renderDirectorCut({ ...args, sources: [{ ...sources[0]!, sha256: "0".repeat(64) }, sources[1]!] }))
        .rejects.toThrow(/摘要/);
      expect((await readdir(dir)).sort()).toEqual(["a.mov", "b.mov"]);
      const result = await renderDirectorCut(args);
      const raw = ffmpeg(["-i", outputPath, "-map", "0:v", "-fps_mode", "passthrough", "-pix_fmt", "yuv420p", "-f", "rawvideo", "pipe:1"]);
      const stride = 64 * 36 * 3 / 2;
      expect(raw.length).toBe(stride * 60);
      for (let i = 0; i < 60; i++) {
        const pos = i * stride + 18 * 64;
        const id = Math.round((raw[pos + 16]! - 20) / 21) + 10 * Math.round((raw[pos + 48]! - 20) / 21);
        const t = Math.floor(i * 24 / 30);
        const expected = t < 5 ? t + 4 : t < 23 ? 48 + (t - 5) + 19 :
          t < 30 ? (t - 23) + 12 : 48 + (t - 30) + 4;
        expect(id).toBe(expected);
        const found = directorCutFrameAt(result.mapping, i);
        expect(found.sourceFrame + (found.takeId === "b" ? 48 : 0)).toBe(expected);
      }
      const pcm = ffmpeg(["-i", outputPath, "-map", "0:a", "-ac", "1", "-ar", "48000", "-f", "f32le", "pipe:1"]);
      const at = (sample: number) => Math.abs(pcm.readFloatLE(sample * 4));
      for (const moved of [18120, 62120]) expect(at(moved)).toBeGreaterThan(0.1);
      for (const silent of [10120, 52120, 70120]) expect(at(silent)).toBeLessThan(0.02);
      await expect(renderDirectorCut(args)).rejects.toThrow(/已存在/);
      expect((await fingerprint(outputPath)).sha256).toBe(result.sha256);
      for (const s of sources) expect((await fingerprint(s.path)).sha256).toBe(s.sha256);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30000);
});

function ffmpeg(args: string[]) {
  const run = spawnSync(tools.ffmpegPath, ["-hide_banner", "-nostdin", "-v", "error",
    "-threads", "1", "-filter_threads", "1", ...args], { windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
  if (run.status !== 0) throw run.error ?? new Error(run.stderr.toString());
  return run.stdout;
}
