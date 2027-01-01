import { describe, expect, it } from "vitest";
import { parseStagingNotes, stagedDraft, stagingExample } from "./staging-notes";
import { writerArt, writerFilm, type WriterDraft, type WriterShot } from "./writers-room";

function script(): WriterDraft {
  const shots = Array.from({ length: 9 }, (_, i): WriterShot => ({
    title: "镜" + (i + 1), location: "工作间",
    cast: i === 0 ? ["小庄"] : ["田叔", "小叶"], props: ["钢笔"],
    action: i === 5 ? "田叔指向钢笔。" : "手指滑过笔帽。",
    speaker: i === 5 ? "田叔" : "", line: i === 5 ? "打开吧。" : "",
    start: "钢笔在桌面", end: "钢笔留在桌面", camera: "固定", framing: "medium",
    focus: "钢笔", holderIn: "桌面", holderOut: "桌面", reveal: "", withhold: "",
    seconds: i < 6 ? 4 : 3, sourceQuote: "the gift",
  }));
  return { round: 2, analysis: ["保留原版"], shots, art: [
    { name: "小叶", look: "蓝外套" }, { name: "钢笔", look: "黑漆银夹" },
    { name: "工作间", look: "右侧窗光" },
  ] };
}

describe("采用前的本地调度", () => {
  it("applies a set of rows atomically and preserves the 33-second cast, dialogue and source", () => {
    const original = script();
    const rows = [
      "06｜焦点｜未拆礼盒", "6|造型|未拆礼盒=深蓝色纸包，白绳",
      "6|起持|田叔", "6|落持|桌面", "6|道具|未拆礼盒",
      "6|起幅|田叔右手持盒", "6|落幅|礼盒静置桌上",
      "6|表演|田叔把礼盒放在桌上。", "6|机位|从窗边向桌面俯拍",
      "6|景别|近景", "7|站位|小叶、田叔", "7|造型|小叶=灰夹克",
    ];
    const draft = stagedDraft(original, rows.join("\r\n"));
    expect(original).toEqual(script());
    expect(draft.shots[5]).toMatchObject({
      props: ["未拆礼盒"], focus: "未拆礼盒", camera: "从窗边向桌面俯拍", framing: "close",
      holderIn: "田叔", holderOut: "桌面", start: "田叔右手持盒", end: "礼盒静置桌上",
      action: "田叔把礼盒放在桌上。",
    });
    expect(draft.shots[6]?.cast).toEqual(["小叶", "田叔"]);
    expect(writerArt(draft, 5)).toContain("深蓝色纸包");
    expect(writerArt(draft, 5)).not.toContain("钢笔");
    for (const index of [6, 8]) {
      expect(draft.shots[index]?.props).toEqual(["钢笔"]);
      expect(writerArt(draft, index)).toContain("黑漆银夹");
      expect(writerArt(draft, index)).toContain("灰夹克");
      expect(writerArt(draft, index)).toContain("右侧窗光");
    }
    const fixed = (d: WriterDraft) => d.shots.map(({ seconds, speaker, line, cast, sourceQuote }) =>
      ({ seconds, speaker, line, cast: [...cast].sort(), sourceQuote }));
    expect(fixed(draft)).toEqual(fixed(original));
    expect(draft.shots.reduce((n, s) => n + s.seconds, 0)).toBe(33);
    let id = 0;
    const film = writerFilm(draft, { episodeId: "ep", frameRate: { num: 24, den: 1 }, targetSeconds: 33,
      id: () => "x" + ++id, scriptRevision: "local" });
    expect(film.proposal.shots[5]?.lines).toEqual([{
      speakerId: film.outline.entities.find(e => e.name === "田叔")?.id,
      beatId: film.outline.beats[5]?.id, text: "打开吧。",
    }]);
    expect(film.script.match(/打开吧。/gu)).toHaveLength(1);
  });

  it("handles empty drafts of notes, new looks, multiple props and explicit clearing", () => {
    const original = script();
    delete original.art;
    const copy = stagedDraft(original, "  \n");
    expect(copy).toEqual(original);
    expect(copy.shots[0]?.props).not.toBe(original.shots[0]?.props);
    expect(parseStagingNotes("\n" + stagingExample)[0]).toEqual({
      line: 2, shot: 1, field: "道具", value: "未拆礼盒",
    });
    expect(stagedDraft(original, stagingExample).art).toHaveLength(1);
    const cleared = "6|道具|无\n6|起持|无\n6|落持|无\n6|焦点|无";
    expect(stagedDraft(original, cleared).shots[5]).toMatchObject({
      props: [], holderIn: "", holderOut: "", focus: "",
    });
    expect(stagedDraft(original, "7|道具|钢笔，纸, 封套").shots[6]?.props).toEqual(["钢笔", "纸", "封套"]);
    for (const [label, framing] of Object.entries({ 特写: "insert", 近景: "close", 中景: "medium", 全景: "wide" }))
      expect(stagedDraft(original, "2|景别|" + label).shots[1]?.framing).toBe(framing);
  });

  it("refuses identity changes, stale references, edits to written dialogue and conflicting same-name looks", () => {
    const original = script();
    for (const bad of [
      "6|站位|田叔", "6|站位|田叔、小叶短发", "6|站位|田叔、田叔", "6|站位|田叔、小叶、小庄",
      "6|道具|钢笔、小庄", "6|道具|钢笔、田叔", "6|道具|钢笔、钢笔", "6|道具|钢笔、工作间",
      "6|道具|新盒", "6|起持|小庄", "6|落持|椅子", "6|焦点|未拆礼盒",
      "6|道具|无\n6|焦点|无", "6|造型|工作间=暗", "6|造型|小庄=浅色帽",
      "6|造型|钢笔=黄铜\n6|道具|新盒\n6|焦点|新盒", "6|造型|钢笔=黄铜\n7|造型|钢笔=红漆",
      "7|表演|回头", "6|表演|田叔：“快走。”", "6|表演|打开吧。", "6|台词|换词",
      "6|时长|6", "6|说话人|小叶", "6|镜号|4", "6|造型|小叶=蓝\n06|造型|小叶=灰",
    ]) expect(() => stagedDraft(original, bad), bad).toThrow();
    expect(original).toEqual(script());
  });

  it("rejects ambiguous delimiters, overflows and invisible controls with no partial edit", () => {
    const original = script();
    for (const bad of [
      "0|焦点|田叔", "10|焦点|田叔", "2.5|景别|全景", "2|景别|广角", "2|焦点|",
      "6|起幅|左|右", "1|机位|侧拍\n1|机位|仰拍", "7|道具|钢笔、、皮套",
      "2|造型|小叶=", "2|造型|小叶=甲=乙", "6|造型|小叶=" + "灰".repeat(241),
      "6|机位|" + "左".repeat(481), "6|道具|钢笔、" + "纸".repeat(65), "6|道具|钢笔、\u200B田叔",
      "6|起幅|左\u2028右", "6|落幅|右\r左", "6|站位|小叶、田叔\u0000",
      "6|道具|钢笔、" + Array.from({ length: 38 }, (_, i) => "笔" + i).join("、"),
    ]) expect(() => stagedDraft(original, "3|景别|近景\n" + bad), bad).toThrow();
    expect(original).toEqual(script());
  });
});
