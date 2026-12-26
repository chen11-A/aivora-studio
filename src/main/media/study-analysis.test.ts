import { describe, expect, it } from "vitest";
import {
  emptyStudyShot, initialStudyEdit, mergeStudyShots, studyDraft, validStudyEdit, type StudyScan,
} from "../../shared/reference-study";
import { soundOrder, studyBreakdown, studyPulses } from "../../shared/study-analysis";
import { measureStudyFrames } from "./study-frame-metrics";

function picture(light: (x: number, y: number) => number) {
  return Buffer.from(Array.from({ length: 32 * 32 * 3 }, (_, i) =>
    light(Math.floor(i / 3) % 32, Math.floor(i / 96))));
}

const still = picture(() => 70);
const change = picture((x, y) => x < 8 && y < 8 ? 190 : 70);
function clip(frames: Buffer[], candidates: number[] = []): StudyScan {
  return {
    start: 12, end: 12 + frames.length / 10, times: frames.map((_, i) => 12 + i / 10),
    metrics: measureStudyFrames(Buffer.concat(frames)), candidates,
    sha256: "b".repeat(64), audioState: "absent", differences: [], images: [], rms: [], warning: "",
  };
}

describe("local automatic shot study", () => {
  it("distinguishes a brightness lift from local performance and a translated texture", () => {
    const lit = clip([still, picture(() => 125), picture(() => 220)]);
    expect(lit.metrics?.[1]).toMatchObject({ light: 125, contrast: 0, changedPercent: 0, localDelta: 0 });
    expect(studyBreakdown(lit, [emptyStudyShot(0)])!.rows[0]!.actions).toEqual([]);
    const pan = clip([0, 1, 2, 3, 4].map(dx => picture((x, y) =>
      ((x + 32 - dx) % 32 * 79 + y * 13 + ((x + 32 - dx) % 32) * y * 31) % 193)));
    const row = studyBreakdown(pan, [emptyStudyShot(0)])!.rows[0]!;
    expect(row.motion).toMatchObject({ x: 4, y: 0, pairs: 4, coherent: true });
    expect(row.actions).toEqual([]);
  });

  it("keeps a one-frame flash distinct from an insert, without silently removing either", () => {
    const scan = clip([still, still, picture(() => 240), still, still, change, still], [2, 3, 5, 6]);
    const edit = initialStudyEdit(scan);
    const rows = studyBreakdown(scan, edit.shots)!.rows;
    expect(rows[1]).toMatchObject({ flash: true, brief: true, method: undefined });
    expect(rows[3]).toMatchObject({ flash: false, brief: true });
    expect(rows[3]!.method?.technique).toContain("插入");
    expect(edit.shots).toHaveLength(5);
    expect(edit.technique).toBe("");
  });

  it("follows source PTS, groups action in a long take and stops measuring against a corrected cut", () => {
    const scan = clip([still, still, change, ...Array<Buffer>(27).fill(change), ...Array<Buffer>(30).fill(still)]);
    scan.times[2] = 12.213;
    const edit = initialStudyEdit(scan);
    const row = studyBreakdown(scan, edit.shots)!.rows[0]!;
    expect(row.long).toBe(true);
    expect(row.actions).toHaveLength(2);
    expect(row.actions[0]).toMatchObject({ from: 12.213, to: 12.3, peak: 2, hotspot: 0 });
    expect(row.actions[0]!.hold).toBeGreaterThan(2);
    const shifted = studyBreakdown(scan, [...edit.shots, emptyStudyShot(2)])!.rows;
    expect(shifted.flatMap(r => r.actions.map(a => a.peak))).toEqual([30]);
    expect(edit.confirmed).toBe(false);
  });

  it("treats comic gutters as visual evidence only", () => {
    const frame = picture(x => x === 15 ? 0 : 170);
    const scan = clip(Array<Buffer>(10).fill(frame));
    const edit = initialStudyEdit(scan);
    expect(studyBreakdown(scan, edit.shots)!.rows[0]!.panels).toBe(true);
    expect(edit.shots[0]!.observation).toBe("");
  });

  it("keeps sound continuous across cuts, and treats the end of a short track as unknown", () => {
    const scan = clip([still, still, still, still, still, still, change, change, change, change], [4]);
    scan.audioState = "decoded";
    scan.audioDuration = 0.83;
    scan.rms = [0, 0, 0.13, 0.1, 0.12, 0.19, 0.11, 0.1, 0.12];
    const edit = initialStudyEdit(scan);
    const result = studyBreakdown(scan, edit.shots)!;
    expect(result.sounds.pulses).toHaveLength(1);
    const pulse = result.sounds.pulses[0]!;
    expect(pulse).toMatchObject({ from: 12.2, to: 12.83, peakAt: 12.5, across: [12.4], openEnd: true });
    expect(result.rows[1]!.pair?.gap).toBeCloseTo(0.4);
    expect(soundOrder(12.6, pulse.from)).toContain("早");
    expect(soundOrder(12.1, 12.2)).toContain("待核");
    expect(soundOrder(12, 12.2)).toContain("晚");
    expect(studyPulses(scan, [12.2, 12.83]).pulses[0]!.across).toEqual([]);
    expect(studyPulses({ ...scan, audioState: "unreadable" }, []).pulses).toEqual([]);
    expect(studyPulses({ ...scan, rms: [0.1, 0.1] }, []).pulses[0]!.entered).toBe(false);
    expect(edit.marks).toEqual([]);
  });

  it("suggests a boundary without authoring one, merges narrative annotations, transfers only abstraction", () => {
    const scan = clip([...Array<Buffer>(8).fill(still), ...Array<Buffer>(8).fill(picture(() => 185))], [8]);
    scan.audioState = "decoded";
    scan.rms = Array<number>(16).fill(0);
    const edit = initialStudyEdit(scan);
    expect(studyBreakdown(scan, edit.shots)!.rows[1]!.sceneCue).toContain("换场");
    expect(edit.shots[1]?.scene).toBe(false);
    edit.shots[0]!.narrative = "前半";
    edit.shots[1]!.narrative = "后半";
    const merged = mergeStudyShots(edit.shots, 1)!;
    expect(merged[0]?.narrative).toBe("前半 / 后半");
    const authored = { ...edit, shots: merged, technique: "用光区分段", condition: "前后对照", counterexample: "闪烁" };
    expect(validStudyEdit(scan, { ...authored, confirmed: true })).toBe(false);
    expect(JSON.stringify(studyDraft(scan, authored))).not.toMatch(/前半|后半|metrics|sceneCue/);
    edit.shots[1]!.narrative = "字".repeat(240);
    expect(mergeStudyShots(edit.shots, 1)).toBeUndefined();
  });
});
