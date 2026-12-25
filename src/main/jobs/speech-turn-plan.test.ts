import { describe, expect, it } from "vitest";
import type { Asset, Shot } from "../../shared/types/domain";
import { prepareSpeechTurns } from "./speech-turn-plan";

const actors = [
  { id: "a", kind: "character", name: "林晚", voiceId: "nova" },
  { id: "b", kind: "character", name: "沈砚", voiceId: "onyx" },
  { id: "p", kind: "prop", name: "林晚", voiceId: "wrong" },
] as Asset[];

const shot = {
  dialogue: "灯还亮着吗？早就灭了。",
  dialogueTurns: [
    { id: "one", speaker: "林晚", speakerAssetId: "a", text: "灯还亮着吗？" },
    { id: "two", speaker: "沈砚", speakerAssetId: "b", text: "早就灭了。", isOffScreen: true },
  ],
} as Shot;

describe("confirmed speech turn planning", () => {
  it("locks each line to its own character and voice", () => {
    expect(
      prepareSpeechTurns(shot, actors).map(({ text, voiceId, isOffScreen }) => ({
        text,
        voiceId,
        isOffScreen,
      })),
    ).toEqual([
      { text: "灯还亮着吗？", voiceId: "nova", isOffScreen: false },
      { text: "早就灭了。", voiceId: "onyx", isOffScreen: true },
    ]);
  });

  it("rejects missing lines, wrong identity and absent voice before dispatch", () => {
    expect(() => prepareSpeechTurns({ ...shot, dialogue: "灯还亮着吗？" }, actors)).toThrow(/不一致/);
    expect(() => prepareSpeechTurns(shot, [{ ...actors[0]!, kind: "prop" }, actors[1]!] as Asset[])).toThrow(
      /未确认/,
    );
    expect(() => prepareSpeechTurns(shot, [actors[0]!, { ...actors[1]!, voiceId: null }])).toThrow(/声线/);
  });
});
