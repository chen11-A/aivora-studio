import { describe, expect, it } from "vitest";
import type { ProjectWorkspace, Shot } from "@shared/types/domain";
import { canLearn, localMatches, observationContext } from "./experience";
import { draftFor, nextBook, reusable, type Book, type Card } from "./techniques";

const target = {id: "s", episodeId: "e", scale: "近景", cameraMove: "固定",
  characterAssetIds: ["a"], propAssetIds: ["letter"]} as Shot;
const lesson = observationContext({} as ProjectWorkspace, target);
const good: Card = {...draftFor("prop"), id: "40d12490-a44e-48df-b02d-7f003a77378f", created: "2026-12-26T01:00:00Z",
  observation: "接触后再抽出", role: "正例", lesson, enabled: true};
const book = (...cards: Card[]): Book => ({cards, changes: []});

describe("director local experience", () => {
  it("retrieves the relevant case over a newer unrelated one and keeps a counterexample separate", () => {
    const other = {...good, id: "other", lesson: {...lesson, shot: "x", props: []}};
    const warn = {...good, id: "warn", role: "反例" as const, enabled: false};
    const pairs = localMatches(book(other, good, warn), "prop", target);
    expect(pairs.example).toBe(good);
    expect(pairs.warning).toBe(warn);
    expect(pairs.reasons).toContain("同道具");
    expect(localMatches(book(warn), "prop", target).example).toBeUndefined();
  });
  it("excludes expired or out-of-scope evidence and can roll back a local revision", () => {
    const old = {...good, lesson: {...lesson, expires: "2026-12-26T01:00:00Z"}};
    expect(localMatches(book(old), "prop", target, Date.parse(old.created)).example).toBeUndefined();
    const other = {...good, lesson: {...lesson, episode: "other", scope: "分集" as const}};
    expect(localMatches(book(other), "prop", target).example).toBeUndefined();
    const newer = {...good, id: "994c74d3-f339-4d4d-acdf-314abf429162", parent: good.id};
    const after = book(good, newer);
    expect(localMatches(after, "prop", target).example).toBe(newer);
    expect(localMatches(nextBook(after, newer, "撤回"), "prop", target).example?.id).toBe(good.id);
  });
  it("never learns taste from compromise or blames a model for missing controls", () => {
    expect(canLearn({...lesson, reason: "预算妥协", kind: "本剧偏好"}, "正例")).toBe(false);
    expect(canLearn({...lesson, kind: "模型观察"}, "反例")).toBe(false);
    expect(canLearn({...lesson, kind: "模型观察", reason: "输入或交接", task: {id: "j", model: "v",
      protocol: "a", input: "b", mode: "first_last", receipt: true}}, "反例")).toBe(false);
    expect(reusable({...good, lesson: {...lesson, kind: "作品事实"}})).toBe(false);
    expect(reusable({...good, lesson: {...lesson, reason: "临时占位"}})).toBe(false);
  });
});
