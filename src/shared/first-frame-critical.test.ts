import { expect, it } from "vitest";
import { detectFirstFrameCriticalChecks } from "./first-frame-critical";

it("从明确首帧条件识别门、手和铃，未提及不声称通过", () => {
  expect(detectFirstFrameCriticalChecks({ visualPrompt: "关上门，手掌握住门把，铜铃挂在门扇上。", sourceSpan: null }, undefined))
    .toEqual(["door_closed", "hand_contact", "bell_attachment"]);
  expect(detectFirstFrameCriticalChecks({ visualPrompt: "空旷山坡，风吹草动。", sourceSpan: null }, undefined)).toEqual([]);
});
