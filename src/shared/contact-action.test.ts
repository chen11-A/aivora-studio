import { describe, expect, it } from "vitest";
import { ShotPerformanceSheetSchema } from "./types/performance-sheet";
import { compileContactAction, sampleContactAction } from "./contact-action";

function compile(visualPrompt: string, ...actions: string[]) {
  const performanceSheet = actions.length ? ShotPerformanceSheetSchema.parse({
    sourceMode: "ai", beats: actions.map((action, i) => ({ order: i + 1, action, timeRange: i + "–" + (i + 1) + "秒" })),
  }) : null;
  return compileContactAction({ visualPrompt, durationSec: 4, performanceSheet });
}

describe("paper contact preview", () => {
  it("seats the finger on the free edge before either page moves, independently of the insert", () => {
    const plan = compile("翻书后抽出纸条", "翻开书页", "翻到夹页", "夹紧纸角", "抽出两厘米");
    for (const start of [0, 1]) {
      expect(sampleContactAction(plan, start + 0.13)).toMatchObject({ pageAngleDeg: 0, pageContact: 1, pinch: 0 });
      for (let frame = 0; frame < 24; frame++) {
        const s = sampleContactAction(plan, start + frame / 24);
        if (s.pageAngleDeg > 0 && s.pageAngleDeg < 180) expect(s.pageContact).toBe(1);
        expect([s.contact, s.pinch, s.pullCm]).toEqual([0, 0, 0]);
      }
    }
    expect(sampleContactAction(plan, 3)).toMatchObject({ pageContact: 0, pinch: 1, pullCm: 0 });
  });
  it("keeps a covered insert still until a pinch, then exposes half and holds", () => {
    const sheet = ShotPerformanceSheetSchema.parse({ sourceMode: "ai",
      keepConstraints: ["上层纸遮住尚未抽出的部分"],
      beats: [
        ["0-1.3s", "翻书，纸条在夹层内"],
        ["1.3-1.7s", "翻到夹页，露出一小角"],
        ["1.7-2.1s", "指尖停顿，捏住纸角"],
        ["2.1-3.5s", "继续捏紧，信纸与手指同步滑出，直至约一半露出"],
        ["3.5-4s", "停止移动，保持捏住"],
      ].map(([timeRange, action], i) => ({ order: i + 1, timeRange, action })),
    });
    const p = compileContactAction({ visualPrompt: "夹住纸条抽出半张", durationSec: 4, performanceSheet: sheet });
    const at = (t: number) => sampleContactAction(p, t);
    expect(at(0).exposureCm).toBe(0);
    expect(at(1.7)).toMatchObject({ leafAngles: [180, 180], exposureCm: 1.4, pullCm: 0 });
    expect(at(2.1)).toMatchObject({ pinch: 1, contact: 1, pullCm: 0 });
    expect(at(2.8).pullCm).toBeCloseTo(2.3);
    expect(at(3.5).exposureCm).toBeCloseTo(6);
    expect(at(4)).toEqual(at(3.5));
  });
  it("uses the timed sheet and follows the closed grip, including seek backwards", () => {
    const plan = compile("手指翻页，抽出信纸", "翻开书页", "食指触到信角", "夹稳信纸", "向上抽出两厘米");
    expect(plan.direction).toBe("up");
    expect(plan.gaps).toEqual([]);
    expect(sampleContactAction(plan, 0.5).pageAngleDeg).toBe(90);
    expect(sampleContactAction(plan, 1).contact).toBe(0);
    expect(sampleContactAction(plan, 2)).toMatchObject({ contact: 1, pinch: 0 });
    expect(sampleContactAction(plan, 3)).toMatchObject({ contact: 1, pinch: 1, pullCm: 0 });
    expect(sampleContactAction(plan, 4).pullCm).toBe(2);
    expect(sampleContactAction(plan, 3.5).pullCm).toBe(1);
  });
  it("distinguishes an already open book from an instruction to turn another page", () => {
    const plan = compile("已翻开的书本，指尖夹住纸角抽出半张。",
      "保留原有手位和已翻开的书本状态", "书页保持平稳，仅露出纸角",
      "拇指与食指夹紧纸角", "带动纸张滑出，露出约半张");
    expect(plan.steps.map(s => s.kind)).toEqual(["hold", "hold", "pinch", "pull"]);
    expect(plan.gaps).toEqual([]);
    expect(sampleContactAction(plan, 1.5)).toMatchObject({ leafAngles: [], pinch: 0, pullCm: 0 });
    expect(sampleContactAction(plan, 4).exposureCm).toBeCloseTo(6);
    const turn = compile("手指按在已经翻开的书页上，随后翻开下一页。");
    expect(turn.steps.filter(s => s.kind === "turn")).toHaveLength(1);
  });
  it("does not invent a pull from turning or pausing", () => {
    const p = compile("翻书，手指在页上轻轻停顿，不叠加悬浮纸笺。");
    expect(p.steps.map(s => s.kind)).toEqual(["turn", "touch", "hold"]);
    expect(sampleContactAction(p, 4).pullCm).toBe(0);
  });
  it("does not move a negated or future prop", () => {
    const p = compile("只拍手和书，不抽信，只翻页看落款。下一镜夹住信纸抽出半张。");
    expect(p.steps.map(s => s.kind)).toEqual(["turn"]);
  });
  it("stops on a conflicting sheet", () => {
    const p = compile("全程不抽信，只翻页。", "夹住信纸抽出两厘米");
    expect(p.steps).toHaveLength(0);
    expect(p.gaps.length).toBeGreaterThan(0);
  });
  it.each(["抽出信纸两厘米", "夹住信纸再抽出少许", "夹住信纸抽出30厘米", "夹住信纸松开再抽出两厘米"])(
    "does not guess distance or grip for %s", text => {
      const plan = compile(text);
      expect(sampleContactAction(plan, 4).pullCm).toBe(0);
      expect(plan.gaps.length).toBeGreaterThan(0);
    });
  it.each([["半张", 4.2], ["2.5厘米", 2.5], ["15mm", 1.5]] as const)("reads %s", (n, cm) => {
    const p = compile("信纸", "捏住纸边", "抽出" + n, "停住", "松手");
    expect(sampleContactAction(p, 4)).toMatchObject({ pullCm: cm, pinch: 0, contact: 0 });
  });
  it("rejects invalid timing instead of silently rescaling", () => {
    const p = compile("信纸", "轻触", "捏住", "抽出2cm", "停顿", "松手");
    expect(p.steps).toHaveLength(0);
  });
  it("does not reinterpret other props", () => {
    expect(compile("开门后取出钥匙").relevant).toBe(false);
    expect(compile("手指从桌上捏起钥匙。").relevant).toBe(false);
  });
  it("does not prescribe an optional pause or move the slip after a lost grip", () => {
    const p = compile("信纸", "夹住纸角", "允许自然停顿", "滑脱", "抽出两厘米");
    expect(p.variations).toEqual(["允许自然停顿"]);
    expect(p.steps.map(s=>s.kind)).toEqual(["pinch","release"]);
    expect(sampleContactAction(p,4)).toMatchObject({pinch:0,pullCm:0});
    const recovered = compile("信纸", "夹住纸角", "滑脱", "重新夹稳", "抽出两厘米");
    expect(sampleContactAction(recovered,4)).toMatchObject({pinch:1,pullCm:2});
    const dropped = compile("信纸", "夹住纸角", "抽出两厘米", "滑落", "重夹后抽出半张");
    expect(dropped.gaps.join()).toContain("不能累计");
    expect(sampleContactAction(dropped,4).exposureCm).not.toBe(6);
  });
});
