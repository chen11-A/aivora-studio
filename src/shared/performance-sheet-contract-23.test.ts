import { describe, expect, it } from "vitest";
import { performanceContractConflict } from "./performance-sheet";

type Row23 = {
  id: string;
  input: string;
  expected: "放行" | "需处理";
  sheetAction?: string;
};

const CASES_23: ReadonlyArray<Row23> = [
  { id: "noEyeFocus", input: "只拍手和书，不露脸，不要对焦眼睛，焦点保持在信纸上。", expected: "放行" },
  { id: "faceLater", input: "只拍手和书，不露脸。下一镜才对焦她的眼睛。", expected: "放行" },
  { id: "between", input: "手部特写。先别抽信，等书页翻开之后再抽出信纸。", expected: "放行" },
  { id: "partial", input: "只拍手部。信从书里抽出一点，不能整张抽出来。", expected: "放行" },
  { id: "door", input: "推开门走进书店，身后的门慢慢关上。", expected: "放行" },
  { id: "letterOnly", input: "仅拍夹页信，食指触到信角后停住，不抽出信纸。", expected: "放行" },
  { id: "holdDoor", input: "林晚的手停在把手上，门保持关着。取消之前的推门动作。", expected: "放行" },
  { id: "doorConflict", input: "整镜不要开门，林晚用手把门推开。", expected: "需处理" },
  { id: "unseen", input: "画面无人，只拍桌上的信，镜头锁定林晚的双眼。", expected: "需处理" },
  { id: "changed", input: "镜头从头到尾都不能移动，镜头全程向右横移。", expected: "需处理" },
  { id: "onlyProp", input: "只拍信封，手指不能入画，手指在画面中央按住信封。", expected: "需处理" },
  { id: "newVer", input: "只拍手和书，抽出夹页信。改为信留在书里，全程不取出来。", expected: "需处理" },
  { id: "pause", input: "只拍手和书，指尖先停半拍，再夹住信纸抽出一点。", expected: "放行" },
  { id: "bounded", input: "手部特写，抽出两厘米就停，不要把信全部抽出。", expected: "放行" },
  { id: "sequence", input: "只拍手和书，前两秒不抽信，后两秒夹住信角抽出少许。", expected: "放行" },
  { id: "still", input: "只拍手和书，不抽信，只翻页看落款。", expected: "放行" },
  { id: "face", input: "林晚低头看信后缓慢抬眼。面部特写，焦点在眼睛。", expected: "放行" },
  { id: "conflict", input: "只拍手和书，夹住信角抽出两厘米。改成只看落款，不抽信。", expected: "需处理" },
  { id: "contact", input: "指尖还没有碰到信纸，信纸已经被她的手指夹起。", expected: "需处理" },
  { id: "faceConflict", input: "全程只拍手和书，不露脸。镜头全程对焦她的双眼。", expected: "需处理" },
  { id: "other", input: "只拍手和书，不抽出书签，只抽出信纸。", expected: "放行" },
  {
    id: "stillSheet",
    input: "全程只拍手和书，不抽信，只翻页看落款。",
    expected: "需处理",
    sheetAction: "夹住信纸抽出两厘米",
  },
  {
    id: "eyeSheet",
    input: "全程只拍手和书，不露脸。指尖轻触信角。",
    expected: "需处理",
    sheetAction: "视线先行，锁定双眼，再抬头。",
  },
];

describe("23-case director & performance prompt semantic contract", () => {
  it("matches expected allow/block verdict on all 23 benchmark cases (23/23)", () => {
    expect(CASES_23).toHaveLength(23);
    for (const row of CASES_23) {
      const sheet = row.sheetAction
        ? {
            intent: "",
            openingState: "",
            beats: [{ order: 1, timeRange: "0.0-4.0s", action: row.sheetAction }],
            keepConstraints: [],
            endingState: "",
          }
        : null;
      const result = performanceContractConflict(row.input, sheet);
      if (row.expected === "放行") {
        expect(result, `${row.id} should be allowed but got: ${result}`).toBeNull();
      } else {
        expect(result, `${row.id} should be blocked`).toEqual(expect.any(String));
      }
    }
  });
});

it("distinguishes stopping a timed extraction from a whole-shot prohibition", () => {
  const beats = [
    { order: 1, timeRange: "2-3s", action: "夹稳后沿书面向上抽出两厘米，信纸下半仍被书页遮挡" },
    { order: 2, timeRange: "3-4s", action: "手停在信纸左边，留出右侧落款，不再继续抽纸" },
  ];
  const sheet = { intent: "", openingState: "", beats, keepConstraints: [], endingState: "" };
  const compiled = "[单镜表演单]\n" + beats.map(b => b.timeRange + "｜" + b.action).join("\n");
  expect(performanceContractConflict("先碰纸再抽出一部分。", sheet, "", compiled)).toBeNull();
  expect(performanceContractConflict("全程禁止抽出信纸。", sheet, "", compiled)).toBeTruthy();
  expect(performanceContractConflict("先碰纸再抽出。", { ...sheet, beats: [
    beats[0]!, { ...beats[1]!, timeRange: "1-2s" },
  ] })).toBeTruthy();
});

it("distinguishes the covered remainder of an object from a ban on pulling it out", () => {
  const visual = "手指沿纸面抽出半张信纸。";
  const constraint = "上方书页持续遮挡尚未抽出的部分。";
  const sheet = {
    intent: "", openingState: "", endingState: "", keepConstraints: [constraint],
    beats: [{ order: 1, timeRange: "0-4s", action: "指尖捏紧纸角，随抽取连续移动。" }],
  };
  expect(performanceContractConflict(visual, sheet, "", "[单镜表演单]\n" + constraint)).toBeNull();
  expect(performanceContractConflict(visual + "未抽出的另一半由书页遮挡。", sheet)).toBeNull();
  for (const ban of ["全程不得抽出信纸", "不要抽出尚未抽出的部分", "不抽出的部分也要看清"]) {
    expect(performanceContractConflict(visual, { ...sheet, keepConstraints: [constraint, ban] })).toBeTruthy();
  }
  expect(performanceContractConflict(visual, sheet, "禁止抽出")).toBeTruthy();
});
