import { describe, expect, it } from "vitest";
import { draftFor, inspiration, nextBook, type Book, type Card } from "./techniques";

const empty: Book = {cards: [], changes: []};
const card: Card = { ...draftFor("prop"), observation: "夹住后再移动", role: "正例",
  id: "0a244ab2-23b4-4567-a8bc-72ada87421ee", created: "2026-12-26T00:00:00Z", enabled: false };

describe("project technique sign-off", () => {
  it("requires approval, keeps counterexamples out of the suggestion and remembers withdrawal", () => {
    const saved = nextBook(empty, card, "保存");
    expect(inspiration(saved, "prop").example).toBeUndefined();
    const enabled = nextBook(saved, card, "启用");
    expect(inspiration(enabled, "prop").example?.id).toBe(card.id);
    expect(inspiration(enabled, "glance").example).toBeUndefined();
    const retired = nextBook(enabled, enabled.cards[0]!, "撤回");
    expect(inspiration(retired, "prop").example).toBeUndefined();
    expect(retired.changes[0]?.event).toBe("撤回");
    expect(() => nextBook(retired, retired.cards[0]!, "启用")).toThrow();
  });
  it.each(["反例", "临时妥协", "尚待验证"] as const)("never treats %s as a positive rule", role => {
    const other = {...card, role};
    const saved = nextBook(empty, other, "保存");
    expect(() => nextBook(saved, other, "启用")).toThrow();
    expect(inspiration(saved, "prop").example).toBeUndefined();
    expect(Boolean(inspiration(saved, "prop").warning)).toBe(role === "反例");
  });
});
