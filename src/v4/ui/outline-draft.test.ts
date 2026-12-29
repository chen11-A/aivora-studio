import { describe, expect, it } from "vitest";
import { prepareOutline } from "./outline-draft";
describe("local line-oriented outline", () => {
  it("retains source offsets, scene order, speakers and final action", () => {
    const source = "场次1：书店\r\n阿宁：你好。\r\n\r\n场次2：街道\n阿宁：再见。\n她走了。";
    let i = 0;
    const outline = prepareOutline(source, "script", "episode", () => String(++i));
    expect(outline.scenes.map(scene => scene.title)).toEqual(["书店", "街道"]);
    expect(outline.entities.map(entity => entity.name)).toEqual(["阿宁"]);
    expect(outline.beats.map(beat => beat.text)).toEqual(["场次1：书店", "你好。", "场次2：街道", "再见。", "她走了。"]);
    expect(outline.beats.filter(beat => beat.kind === "dialogue").map(beat => beat.speakerId)).toEqual([outline.entities[0]!.id, outline.entities[0]!.id]);
    expect(outline.beats.every(beat => source.slice(beat.sourceStart, beat.sourceEnd).includes(beat.text))).toBe(true);
    expect(outline.beats.at(-1)?.sourceEnd).toBe(source.length);
  });
});
