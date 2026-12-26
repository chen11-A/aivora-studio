import { describe, expect, it } from "vitest";
import { ShotSchema } from "@shared/types/domain";
import { mismatch, repeatsEvidence, sourceIssue } from "@shared/technique-fit";
import { localMatches } from "./experience";
import { draftFor, lineageIssue, nextBook, type Book, type Card, type Lesson } from "./techniques";

const lesson: Lesson = {scope: "作品", kind: "导演方法", reason: "动作", episode: "A", scene: "1", shot: "a",
  props: ["paper"], people: [], blocking: false, scale: "近景", move: "固定", actionRule: "page"};
const example: Card = {...draftFor("prop"), role: "正例", enabled: true, observation: "拉到半张停下", lesson,
  id: "d777d0cd-27c1-4739-a18f-c5d4b111ff7c", created: "2026-12-26T00:00:00Z"};
const revision: Card = {...example, id: "34e8a31a-6442-4d68-b305-6ab8301c91c7", parent: example.id};
const target = ShotSchema.parse({
  episodeId: "B", sceneId: "2", id: "b", updatedAt: "t1", orderIndex: 0, title: "镜头 B",
  characterAssetIds: [], propAssetIds: ["paper"], visualPrompt: "手指夹紧信纸，沿书页抽出一半。不要悬浮。",
});
const book: Book = { cards: [revision, example], changes: [] };

describe("local director decisions", () => {
  it("matches page movement but keeps unrelated prop mechanisms out", () => {
    expect(localMatches(book, "prop", target).example?.id).toBe(revision.id);
    for (const visualPrompt of ["从书页中魔法悬浮", "抽刀出鞘", "从左手转交到右手"]) {
      expect(localMatches(book, "prop", {...target, visualPrompt}).example).toBeUndefined();
    }
    expect(mismatch(example, {...target, visualPrompt: "左手夹住纸角，右手压紧书页"})).toBeUndefined();
    expect(mismatch(example, target, "纸张自行飘起")).toBeTruthy();
    expect(mismatch(example, target, "禁止悬浮但随后允许悬浮")).toBeTruthy();
    const pendant = {...example, lesson: {...lesson, actionRule: "contact" as const, props: ["jade1"]}};
    expect(mismatch(pendant, {...target, visualPrompt: "拿起玉佩", propAssetIds: ["jade2"]})).toBeTruthy();
    expect(mismatch(pendant, {...target, visualPrompt: "拿起玉佩", propAssetIds: ["jade1"]})).toBeUndefined();
    expect(mismatch({...pendant, lesson: {...pendant.lesson, props:["book","jade1"]}},
      {...target, visualPrompt: "拿起玉佩", propAssetIds: ["book","jade2"]})).toBeTruthy();
  });

  it("invalidates descendants on source deletion, withdrawal and the exact UTC expiry", () => {
    for (const removal of ["删除", "撤回"] as const) {
      const result = nextBook(book, example, removal);
      expect(localMatches(result, "prop", target).example).toBeUndefined();
      expect(() => nextBook(result, revision, "启用")).toThrow();
    }
    const archived = {...example, lesson: {...lesson, expires: example.created}};
    expect(sourceIssue(archived, target, Date.parse(example.created))).toBeTruthy();
    expect(sourceIssue({...example, lesson: {...lesson, scope: "分集"}}, target)).toBeTruthy();
    const old = {...book, cards: [revision, archived]};
    expect(lineageIssue(old, revision, Date.parse(example.created) - 1)).toBeUndefined();
    expect(lineageIssue(old, revision, Date.parse(example.created))).toBeTruthy();
    const temporary = {...example, role: "临时妥协" as const, enabled: false};
    expect(lineageIssue({...book, cards: [temporary, revision]}, revision)).toBeTruthy();
  });

  it("does not use an edited holdout as a permanent promotion or a veto elsewhere", () => {
    const evaluated: Book = { ...book, cards: [example], holdouts: [{cardId: example.id, shotId: "b",
      shotVersion: "t1", sceneId: "2", episodeId: "B", at: example.created, result: "原方案", reason: "不适用"}]};
    expect(localMatches(evaluated, "prop", target).example).toBeUndefined();
    expect(localMatches(evaluated, "prop", {...target, updatedAt: "t2"}).example?.id).toBe(example.id);
    expect(nextBook(evaluated, example, "删除").holdouts).toEqual([]);
  });

  it("rejects copied local notes even with punctuation changes", () => {
    const study = {...example, source: "本机拉片" as const};
    expect(repeatsEvidence(study, "拉到半张，停下。")).toBe(true);
    expect(repeatsEvidence(study, "复现独有的分镜对白内容", ["独有的分镜对白内容"])).toBe(true);
    expect(repeatsEvidence(study, "指腹贴住纸的边缘，缓慢平移。")).toBe(false);
  });
});
