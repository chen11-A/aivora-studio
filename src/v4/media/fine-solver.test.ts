import { describe, expect, it } from "vitest";
import { compileDirectorCut } from "./director-cut-plan";
import { solveFine, type FineChoice } from "./fine-solver";
import { TICKS_PER_SECOND } from "../timeline/time";
import type { MediaProbe } from "./types";

type Track = Parameters<typeof solveFine>[0]["tracks"][number];
const current: Track = { width: 1280, height: 720, fps: 24, frames: 96, speechStart: 8, speechEnd: 46 };
const previous: Track = { ...current, speechStart: 14 };
const choice: FineChoice = {
  strategy: "reorder", actionStart: 36, actionEnd: 82, dialogueStart: 8, dialogueEnd: 44,
  reactionStart: 64, reactionEnd: 96, reactionX: 0.21, actionX: 0.44, faceX: 0.68, objectY: 0.84,
};

function solve(changes: Partial<FineChoice> = {}, before: Partial<Track> = {}, after: Partial<Track> = {}) {
  const tracks = [{ ...previous, ...before }, { ...current, ...after }];
  const { plan, notes } = solveFine({ tracks, choice: { ...choice, ...changes } });
  const probes = tracks.map(({ fps, frames, width, height }): MediaProbe => {
    const durationTick = frames * TICKS_PER_SECOND / fps;
    return {
      kind: "video", container: "mov", durationTick,
      video: { streamIndex: 0, width, height, frameRate: { num: fps, den: 1 },
        constantFrameRate: true, frameCount: frames, startTick: 0 },
      audio: { streamIndex: 1, sampleRate: 48000, channels: 2, startTick: 0, durationTick },
    };
  });
  const sources = probes.map(({ durationTick }, i) => ({
    takeId: String(i), sha256: String(i).repeat(64), reactionOnly: i === 0, path: "input-" + i,
    sourceInTick: 0, sourceOutTick: durationTick,
  }));
  const mapping = compileDirectorCut({
    plan, sources, width: 1920, height: 1080, frameRate: { num: 30, den: 1 },
    targetFrames: tracks[1]!.frames * 30 / tracks[1]!.fps,
  }, probes);
  return { ...mapping, notes };
}

describe("双镜精剪求解", () => {
  it("两条 24fps 四秒原片，仅取前镜无对白反应，展示后接同步近景，保留完整 48kHz 原声", () => {
    const { video, audio, targetFrames } = solve();
    expect(targetFrames).toBe(120);
    expect(video.map(v => v.role)).toEqual(["reaction", "action", "reaction", "dialogue"]);
    expect(video.map(v => v.source)).toEqual([0, 1, 0, 1]);
    const action = video[1]!, speech = video[3]!;
    expect(video[0]!.start).toBeGreaterThanOrEqual(choice.reactionStart);
    expect(video[0]!.end).toBeLessThanOrEqual(video[2]!.start);
    expect(video[2]!.end).toBeLessThanOrEqual(choice.reactionEnd);
    expect(video[0]!.crop!.width).toBeGreaterThan(video[2]!.crop!.width);
    expect(action.start).toBeGreaterThanOrEqual(choice.actionStart);
    expect(action.end).toBeLessThanOrEqual(choice.actionEnd);
    expect(action.crop!.width).toBeGreaterThan(speech.crop!.width);
    expect(speech.end - action.start).toBeLessThanOrEqual(6);
    expect(speech.crop!.height).toBeLessThan(choice.objectY * current.height);
    expect(speech.end).toBeGreaterThanOrEqual(current.speechEnd!);
    expect(speech.outputEndFrame).toBe(120);
    expect(audio.map(a => [a.source, a.start, a.end])).toEqual([[1, speech.end, 96], [1, 0, speech.end]]);
    expect(audio[0]!.sourceStartSample).toBe(audio[1]!.sourceEndSample);
    expect(audio[1]!.outputEndSample).toBe(192000);
    expect(speech.outputStartTick - speech.sourceInTick).toBe(audio[1]!.outputStartTick);
    expect(action.outputEndTick).toBeLessThanOrEqual(audio[1]!.outputStartTick + 8 * TICKS_PER_SECOND / 24);
  });

  it("不同帧率下反应只取两个原片时钟都能精确表示的时长，前镜说话未完不可用", () => {
    const { video } = solve({ reactionStart: 48, reactionEnd: 120 }, { frames: 120, fps: 30, speechEnd: 77 });
    const reactions = video.filter(v => v.source === 0);
    expect(reactions).toHaveLength(2);
    for (const r of reactions) {
      expect(r.start).toBeGreaterThanOrEqual(77);
      expect((r.end - r.start) % 5).toBe(0);
    }
    expect(video.at(-1)!.outputEndFrame).toBe(120);
  });

  it("建议缺对白帧时保留声点，缺稳定声点时注明模型建议要听审", () => {
    expect(solve({ dialogueStart: 0, dialogueEnd: 0 }).audio[0]!.start).toBeGreaterThanOrEqual(46);
    const absent = { speechStart: null, speechEnd: null };
    const { notes, video } = solve({}, absent, absent);
    expect(notes.join(" ")).toMatch(/按建议对白窗/);
    expect(notes.join(" ")).toMatch(/口型/);
    expect(video.at(-1)!.end).toBeGreaterThanOrEqual(44);
    expect(() => solve({ dialogueStart: 0, dialogueEnd: 0 }, {}, absent)).toThrow(/帧范围/);
  });

  it("前镜只剩一个可用反应时不重复，声点变化后重新选窗", () => {
    const { video, audio } = solve({ actionEnd: 94 }, { speechEnd: 87 }, { speechEnd: 51 });
    expect(video.map(v => v.role)).toEqual(["action", "reaction", "dialogue"]);
    expect(video[1]!.start).toBeGreaterThanOrEqual(87);
    expect(audio[0]!.start).toBeGreaterThanOrEqual(51);
  });

  it("保留原版不取前镜画面，缺素材不得降级成拼接", () => {
    const result = solve({ strategy: "keep", reactionStart: 0, reactionEnd: 0 });
    expect(result.video).toHaveLength(1);
    expect(result.video[0]).toMatchObject({ source: 1, start: 0, end: 96 });
    expect(result.video[0]!.crop).toBeUndefined();
    expect(result.audio).toHaveLength(1);
    expect(result.audio[0]).toMatchObject({ source: 1, start: 0, end: 96 });
    expect(() => solve({ strategy: "missing" })).toThrow(/缺少必要/);
  });

  it("拒绝无声点余量、重复动作、时长不足、时基与坐标无效", () => {
    expect(() => solve({}, { speechEnd: 96 })).toThrow(/反应素材/);
    expect(() => solve({}, {}, { speechEnd: 96 })).toThrow(/对白直至/);
    expect(() => solve({ actionStart: 20, actionEnd: 42 })).toThrow(/重合过多/);
    expect(() => solve({ reactionStart: 95, actionEnd: 60 })).toThrow(/原速拼满/);
    expect(() => solve({ actionEnd: 39 })).toThrow(/动作依据不足/);
    expect(() => solve({ actionEnd: 97 })).toThrow(/帧范围/);
    expect(() => solve({ actionStart: 27.3 })).toThrow(/帧范围/);
    expect(() => solve({ faceX: 1.2 })).toThrow(/坐标/);
    expect(() => solve({ objectY: NaN })).toThrow(/坐标/);
    expect(() => solve({}, {}, { frames: 95 })).toThrow(/对齐/);
    expect(() => solve({}, {}, { speechEnd: null })).toThrow(/声点依据/);
  });
});
