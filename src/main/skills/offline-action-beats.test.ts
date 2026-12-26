import { expect, it, vi } from "vitest";
import { compilePerformanceSheetPrompt, performanceContractConflict } from "../../shared/performance-sheet";
import { ProjectWorkspaceSchema } from "../../shared/types/domain";
import { buildOfflinePerformanceSheet, runPerformanceSheetProposal } from "./performance-sheet";

function project(visualPrompt: string, durationSec = 4, title = "工坊") {
  const now = "2026-12-26T00:00:00Z";
  return ProjectWorkspaceSchema.parse({
    project: { id: title, name: title, createdAt: now, updatedAt: now }, dirPath: "memory-only",
    episodes: [{ id: "e", projectId: title, title, orderIndex: 0, scriptText: "", updatedAt: now }],
    scenes: [], assets: [], jobs: [], takes: [],
    shots: [{ id: "s", episodeId: "e", sceneId: "sc", title, scale: "特写", orderIndex: 0, updatedAt: now,
      durationSec, visualPrompt }],
  });
}

function draft(text: string, duration = 4) {
  const ws = project(text, duration);
  const sheet = buildOfflinePerformanceSheet(ws, ws.shots[0]!, "micro_closeup");
  expect(sheet.beats.map((beat) => beat.action).join("")).toBe(text);
  return sheet;
}

it.each([
  {
    title: "钟表维修", duration: 4,
    clauses: ["全程只拍手，不露脸。指尖先触到轮缘，", "再夹稳，", "沿轴向提起两毫米，", "最后停住，轴心仍被手指遮挡。"],
    times: ["0.0-1.0s", "1.0-2.0s", "2.0-3.0s", "3.0-4.0s"], ending: "停住", constraint: "轴心仍被手指遮挡",
  },
  {
    title: "陶艺课", duration: 5.25,
    clauses: ["手部特写。0–1.25秒：双手扶稳陶坯；", "1.25s-4s 食指按下，拇指同时托住内壁；", "4至5.25秒：双手停在原位，不能松开。"],
    times: ["0.0-1.25s", "1.25-4.0s", "4.0-5.25s"], ending: "停在原位", constraint: "不能松开",
  },
])("offline director produces ordered source spans in $title without a text service", async ({ title, duration, clauses, times, ending, constraint }) => {
  const text = clauses.join("");
  const ws = project(text, duration, title);
  const original = structuredClone(ws);
  const runTextModel = vi.fn();
  const result = await runPerformanceSheetProposal({ workspace: ws, shotId: "s", hasScriptRouting: false, runTextModel });
  expect(result.ok).toBe(true);
  expect(runTextModel).not.toHaveBeenCalled();
  expect(ws).toEqual(original);
  const sheet = result.sheet!;
  expect(sheet.sourceMode).toBe("offline_draft");
  expect(sheet.beats).toEqual(clauses.map((action, index) => ({ action, order: index + 1, timeRange: times[index] })));
  expect(sheet.endingState).toContain(ending);
  expect(sheet.keepConstraints.join(" ")).toContain(constraint);
  expect(sheet.intent + sheet.endingState).not.toMatch(/视线|眼神|抬头|肩颈/);
  const compiled = compilePerformanceSheetPrompt(ws, ws.shots[0]!, sheet);
  for (const beat of sheet.beats) expect(compiled).toContain(beat.timeRange + "｜" + beat.action);
  expect(performanceContractConflict(text, sheet, "", "[单镜表演单]\n" + compiled)).toBeNull();
});

it("keeps inline sequencing, punctuation and source coordinates including a terminal hold", () => {
  const sheet = draft("只拍手。先接触边缘再夹住，随后轻轻提起，停住半秒。");
  expect(sheet.beats.map((b) => b.action)).toEqual(["只拍手。先接触边缘", "再夹住，", "随后轻轻提起，", "停住半秒。"]);
  expect(sheet.beats.at(-1)?.timeRange).toBe("3.5-4.0s");
});

it.each([
  "手部特写。标签写着“先按住，再转动，最后停住”。食指轻触标签，不要再转动。",
  "只拍手。不要拿起、放下或推开任何东西。",
  "只拍手。右手按住边缘，同时左手托住底面。全程不动。",
  "  只拍手。右手握住把手，左手托住底面。  ",
  "画面无人。背景出现「按下，随后松开」的提示，不要移动镜头。",
  "手部特写，指尖仅轻触表面，不要松开。下一镜再收回手。",
  "手部特写。指尖先停在原位，不再移动。",
])("does not promote quoted, negated, concurrent or future actions into a sequence: %s", (text) => {
  expect(draft(text, 0.75).beats).toEqual([{ order: 1, action: text, timeRange: "0.0-0.75s" }]);
});

it("preserves explicit negative phases, without treating the initial prohibition as a global lock", () => {
  const text = "手部特写，前一秒不接触，后两秒按住开关。";
  const sheet = draft(text, 3);
  expect(sheet.beats.map((b) => b.timeRange)).toEqual(["0.0-1.0s", "1.0-3.0s"]);
  expect(sheet.keepConstraints.join(" ")).not.toContain("不接触");
  expect(performanceContractConflict(text, sheet)).toBeNull();
});

it("never silently rewrites conflicting authored timecodes", () => {
  const sheet = draft("只拍手。0-3秒轻触边缘，2-4秒提起。");
  expect(sheet.beats.every((beat) => !beat.timeRange)).toBe(true);
  expect(sheet.providerSummary).toContain("时间");
});

it("leaves genuine conflicts for the existing validator", () => {
  const text = "只拍手。全程不得打开盒子。手指随后打开盒子。";
  expect(performanceContractConflict(text, draft(text))).toBeTruthy();
});

it("never splits a quoted insert or drops text at the old 600-character boundary", () => {
  const quoted = "“先推开，再放下。”";
  const sheet = draft("手部特写。" + "背景静止。".repeat(118) + "背面印着" + quoted + "指尖轻触标签。");
  expect(sheet.beats.some((beat) => beat.action.includes(quoted))).toBe(true);
  expect(sheet.beats.every((beat) => beat.action.length <= 600)).toBe(true);
});

it("keeps sub-second cuts and handles short, unambiguous hand actions outside a named profile", () => {
  const sheet = draft("右手先扶稳木柄，随后旋转，最后松开。", 0.5);
  expect(sheet.beats).toHaveLength(3);
  const edges = sheet.beats.map(({ timeRange }) => timeRange.replace(/s$/, "").split("-").map(Number));
  expect(edges[0]![0]).toBe(0);
  expect(edges.at(-1)![1]).toBe(0.5);
  for (const [i, range] of edges.entries()) {
    expect(range[1]).toBeGreaterThan(range[0]!);
    if (i) expect(range[0]).toBe(edges[i - 1]![1]);
  }
});

it("reserves authored pauses within the shot instead of flattening them into equal thirds", () => {
  const sheet = draft("只拍手，先按下，停顿0.5秒，再松开。", 3.5);
  expect(sheet.beats.map((b) => b.timeRange)).toEqual(["0.0-1.5s", "1.5-2.0s", "2.0-3.5s"]);
});

it("keeps a camera instruction and an unchanged grip out of the action count", () => {
  const sheet = draft("手部特写，指尖先按住边缘，镜头移向左侧，仍按住不动，最后松开。");
  expect(sheet.beats).toHaveLength(2);
  expect(sheet.endingState).toContain("最后松开");
  expect(sheet.keepConstraints.join(" ")).not.toContain("最后松开");
});

it("refuses an oversized indivisible quote rather than cutting it in half", () => {
  expect(() => draft("手部特写。表面印着“" + "长句".repeat(304) + "”。")).toThrow("先分句");
});

it("returns an actionable local proposal error on a clause that cannot be represented", async () => {
  const ws = project("手部特写。" + "长句".repeat(305));
  const runTextModel = vi.fn();
  const result = await runPerformanceSheetProposal({ workspace: ws, shotId: "s", hasScriptRouting: false, runTextModel });
  expect(result).toMatchObject({ ok: false, message: expect.stringContaining("先分句") });
  expect(runTextModel).not.toHaveBeenCalled();
});

const original = "原始翻书动作连续保留，手指在页上轻轻停顿。用父亲的留言字幕衔接她低头的反应，不叠加悬浮纸笺。";
const revision = "保留同一本米色旧书、酒红袖口和原机位。翻到夹页时只露出一角旧纸，手指停一下，再轻轻抽出半张。纸贴在页上，手指应挡住纸边。保持四秒，末帧仍低头看书。不要悬浮卡片，不要在镜头里生成文字。";

it.each(["", "\n"])("segments the two existing project paragraphs joined with %j without inventing actions", async (joiner) => {
  const source = original + joiner + revision;
  const ws = project(source, 4);
  const runTextModel = vi.fn();
  const result = await runPerformanceSheetProposal({ workspace: ws, shotId: "s", hasScriptRouting: false, runTextModel });
  expect(runTextModel).not.toHaveBeenCalled();
  expect(result.ok).toBe(true);
  const sheet = result.sheet!;
  expect(sheet.beats.map((beat) => beat.action).join("")).toBe(source);
  expect(sheet.beats.map((b) => b.timeRange)).toEqual(["0.0-1.0s", "1.0-2.0s", "2.0-3.0s", "3.0-4.0s"]);
  const visible = ["手指在页上轻轻停顿", "翻到夹页时只露出一角旧纸", "手指停一下", "再轻轻抽出半张"];
  expect(sheet.beats.map((b) => b.action)).toEqual(visible.map((v) => expect.stringContaining(v)));
  expect(sheet.endingState).toBe("末帧仍低头看书");
  expect(sheet.keepConstraints).toEqual(expect.arrayContaining([
    "原始翻书动作连续保留", "用父亲的留言字幕衔接她低头的反应", "不叠加悬浮纸笺",
    "保留同一本米色旧书、酒红袖口和原机位", "翻到夹页时只露出一角旧纸",
    "纸贴在页上", "手指应挡住纸边", "保持四秒", "不要悬浮卡片", "不要在镜头里生成文字",
  ]));
  const compiled = compilePerformanceSheetPrompt(ws, ws.shots[0]!, sheet);
  expect(performanceContractConflict(source, sheet, "", "[单镜表演单]\n" + compiled)).toBeNull();
});

it("keeps a simple source intent intact but separates the ordered revision", () => {
  expect(draft(original).beats).toHaveLength(1);
  expect(draft(revision).beats.map((b) => b.action)).toEqual([
    expect.stringContaining("翻到夹页"), "手指停一下，", expect.stringContaining("再轻轻抽出半张"),
  ]);
});

it("keeps subtitle and continuity directions out of an unrelated physical sequence", () => {
  const text = "手部特写。指尖轻触面板。字幕写着先按下，再松开。保持原始按压动作，手指停一停，随后滑到右侧。末帧保持原位。禁止转动。";
  const sheet = draft(text);
  expect(sheet.beats.map((b) => b.action)).toEqual([
    expect.stringContaining("指尖轻触面板"), "手指停一停，", expect.stringContaining("随后滑到右侧"),
  ]);
  expect(sheet.endingState).toBe("末帧保持原位");
  expect(sheet.keepConstraints).toContain("字幕写着先按下，再松开。");
  expect(sheet.keepConstraints).not.toContain("再松开");
});
