import { describe, expect, it } from "vitest";
import { printGlassLuma, type GlassSign } from "./glass-sign";
import { atFrame, inkFrame, PaperInkSchema, type InkKey } from "./paper-ink";

const key: InkKey = { frame: 10, corners: [[0,0],[1,0],[1,1],[0,1]],
  mask: [[.2,.1],[.4,.1],[.4,.7],[.2,.7]], page: [[.8,0],[.8,1]], reveal: 100 };
const end: InkKey = { ...key, frame: 30, corners: [[.3,.2],[.94,.1],[.94,.9],[.3,.8]],
  mask: [[.4,.1],[.6,.1],[.6,.7],[.4,.7]] };
const glass: GlassSign = { tone: "frost", strength: 60, originalMark: true, shotRevision: "one" };
const texture = new Uint8Array(512 * 256).fill(255);

describe("projected glass lettering", () => {
  it("moves with the marked door and excludes the moving sleeve and right jamb", () => {
    const middle = atFrame([key, end], 20)!;
    expect(middle.corners[0]).toEqual([.15,.1]);
    const coverage = inkFrame(middle, texture, 100, 100, undefined, 1);
    expect(coverage[4005]).toBe(0);
    expect(coverage[4020]).toBe(255);
    expect(coverage[4040]).toBe(0);
    expect(coverage[4050]).toBe(0);
    expect(coverage[4060]).toBe(255);
    expect(coverage[4079]).toBe(0);
    expect(coverage[4090]).toBe(0);
    expect(atFrame([key, end], 9)).toBeNull();
  });

  it("preserves extreme reflections, untouched pixels and relative brightness", () => {
    const y = Uint8Array.of(16, 37, 68, 129, 178, 210, 235, 102);
    const coverage = Uint8Array.of(255, 255, 255, 255, 255, 255, 255, 0);
    expect(printGlassLuma(y, coverage, glass, false)).toBe(5);
    expect(y[0]).toBe(16);
    expect(y[3]).toBeGreaterThan(129);
    expect(y[6]).toBe(235);
    expect(y[7]).toBe(102);
    expect(y.slice(0, 7)).toEqual(y.slice(0, 7).sort());
    const dark = Uint8Array.of(0, 128, 255);
    expect(printGlassLuma(dark, coverage.slice(0, 3), { ...glass, tone: "charcoal" }, true)).toBe(1);
    expect(dark[1]).toBeLessThan(128);
  });

  it("leaves the paper path unchanged and keeps the extra guard exclusive to glass", () => {
    const paper = inkFrame(key, texture, 100, 100);
    const sign = inkFrame(key, texture, 100, 100, undefined, 1);
    expect(paper[4040]).toBe(255);
    expect(sign[4040]).toBe(0);
    expect(paper[4055]).toBe(sign[4055]);
  });

  it("demands both occluders, full-width unretimed lettering and author confirmation", () => {
    const sha = "b".repeat(64);
    const input = {
      episodeId: "episode", takeId: "b", sha, width: 100, height: 100, count: 48,
      protection: { origin: "locked-tail", fps: 24, count: 48, start: 0, endExclusive: 10,
        sourceTakeId: "a", sourceSha: "a".repeat(64), candidateSha: sha },
      keys: [key, end], glass, text: "拾光铺", face: "宋体", size: 30, x: 30, y: 24, alpha: "A".repeat(174764),
    };
    expect(PaperInkSchema.safeParse(input).success).toBe(true);
    for (const edit of [{ readFrame: 11 }, { glass: { ...glass, originalMark: false } },
      { keys: [key, { ...end, mask: [] }] }, { keys: [key, { ...end, page: undefined }] },
      { keys: [{ ...key, reveal: 35 }, end] }]) {
      expect(PaperInkSchema.safeParse({ ...input, ...edit }).success).toBe(false);
    }
    expect(PaperInkSchema.safeParse({ ...input, glass: undefined, keys: [key, { ...end, reveal: 80 }] }).success).toBe(true);
  });
});
