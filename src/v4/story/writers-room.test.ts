import { describe, expect, it } from "vitest";
import { compileAnimatic } from "../director";
import { validateFilmOutline } from "../film";
import { eventPrompt } from "../film/events";
import { writerContext, writerPreview, type WriterEntry } from "./writer-session";
import { decodeWriter, writerArt, writerFilm, writerJob, writerScript,
  type WriterDraft, type WriterInput, type WriterShot } from "./writers-room";

const input: WriterInput = {
  source: "A cold evening.\r\nJim’s hands set a\r\nsmall parcel on the table. She opened it.",
  targetSeconds: 7, brief: "只拍门口到拆包，别交代后文。",
};
const arrival: WriterShot = {
  title: "进门", location: "公寓", cast: ["德拉", "吉姆"], props: ["纸包"],
  action: "吉姆把纸包放上桌。", speaker: "吉姆", line: "打开吧。", camera: "朝门固定",
  start: "吉姆站在右侧", end: "纸包留在桌上", reveal: "礼物已送达", withhold: "包装保持闭合",
  seconds: 4, sourceQuote: "Jim's hands set a small parcel", framing: "wide",
  focus: "吉姆", holderIn: "吉姆", holderOut: "桌面",
};
const unwrap: WriterShot = {
  title: "展开", location: "公寓", cast: ["德拉"], props: ["纸包", "发梳"],
  action: "德拉在桌面上摊开包装纸。", speaker: "", line: "", camera: "左侧越肩俯拍",
  start: "纸包留在桌上", end: "露出一对发梳", reveal: "发梳", withhold: "",
  seconds: 3, sourceQuote: "She opened it.", framing: "insert",
  focus: "纸包", holderIn: "桌面", holderOut: "桌面",
};
const first: WriterDraft = { round: 1, analysis: ["编剧私有结论"], shots: [arrival, unwrap] };
const second: WriterDraft = { ...first, round: 2, analysis: ["导演私有结论"] };
const ok = { round: 3, analysis: ["第二镜拆包，之前包装保持闭合。"], pass: true, blockers: [] };
function settings() {
  let next = 0;
  return { scriptRevision: "adapted", episodeId: "e", frameRate: { num: 30, den: 1 },
    targetSeconds: 7, id: () => "id-" + ++next };
}

describe("三轮独立请求与证据约束", () => {
  it("indexes a final spoken disclosure by speaker even when the listener holds the purchase", () => {
    const jobInput = {
      source: "Lin held the ticket. Xu said he had sold his bicycle to pay for it.",
      brief: "最后一句才解释钱的来处。", targetSeconds: 9,
    };
    const held: WriterShot = {
      ...arrival, title: "接车票", location: "车站", cast: ["小林", "阿旭"], props: ["车票"],
      speaker: "", line: "", action: "小林抚平票角。", focus: "车票", holderIn: "小林", holderOut: "小林",
      start: "小林左手持票", end: "小林手中的票角平展", reveal: "车票在手", withhold: "不交代来源",
      sourceQuote: "Lin held the ticket", seconds: 3,
    };
    const end: WriterShot = {
      ...held, title: "道别", action: "阿旭朝站台指去。", speaker: "阿旭", line: "我卖了单车给你买的票。",
      sourceQuote: "sold his bicycle", start: held.end, reveal: "钱的来处", withhold: "", seconds: 5,
    };
    const shots = [held, end];
    const one = decodeWriter(1, jobInput, { ...first, shots });
    const two = decodeWriter(2, { ...jobInput, previous: one }, { ...second, shots });
    const initial = writerJob(1, jobInput);
    const revision = writerJob(2, { ...jobInput, previous: two, revision: {
      analysis: ["错把持票人当成买票人"], blockers: ["未拍买票过程"], priorRisks: [],
    } });
    const review = writerJob(3, { ...jobInput, previous: two });
    for (const job of [initial, revision, review]) {
      expect(job.prompt).toContain("出资人");
      expect(job.prompt).toContain("不能推出谁买的");
      expect(job.prompt).toContain("第一人称按 speaker");
      expect(job.prompt).toContain("结尾才说明的原因不要提前拍出");
    }
    for (const job of [initial, revision]) {
      expect(job.prompt).toContain("action 不复述");
      expect(job.prompt).toContain("造型变化仍用同一角色名");
      expect(job.prompt).toContain("总和须等于 targetSeconds");
    }
    for (const job of [revision, review]) {
      const payload = JSON.parse(job.prompt.split("\n").at(-1)!);
      expect(payload.spoken).toEqual([{ shot: 2, speaker: "阿旭", line: end.line }]);
      expect(payload.previous.shots[1].holderOut).toBe("小林");
      expect(payload.timing).toEqual({ plannedSeconds: 8, targetSeconds: 9 });
    }
    expect(revision.prompt).toContain("漏读片尾台词");
    expect(review.prompt).toContain("无须补拍交易现场");
    expect(review.prompt).toContain("不足以证明事情已发生");
    expect(review.prompt).not.toContain("未拍买票过程");
  });

  it("keeps the independent review blind to scripted answers and prior verdicts", () => {
    const original = { ...input, previous: second, stageNotes: "镜1 焦点中心受遮挡" };
    const hints = { ...second, analysis: ["作者的预设答案"], shots: [{ ...arrival,
      title: "标题泄露交易", reveal: "只有导演知道的代价", withhold: "保密结果",
      sourceQuote: "small parcel" }, unwrap] };
    const job = writerJob(3, { ...original, previous: hints });
    expect(job).toEqual(writerJob(3, original));
    const payload = JSON.parse(job.prompt.split("\n").at(-1)!);
    expect(payload.previous.shots[0]).toMatchObject({ action: arrival.action, line: arrival.line,
      props: arrival.props, holderOut: arrival.holderOut });
    for (const key of ["title", "reveal", "withhold", "sourceQuote"])
      expect(payload.previous.shots[0]).not.toHaveProperty(key);
    expect(payload.stageNotes).toBe(original.stageNotes);
    expect(job.prompt).toContain("第几镜");
    expect(job.prompt).toContain("不能证明交易");
    expect(job.prompt).toContain("包装仍封闭");
    expect(job.prompt).toContain("变化前");
    expect(() => writerJob(3, { ...original, revision: {
      analysis: ["旧终审"], blockers: ["缺镜"], priorRisks: [],
    } })).toThrow("只适用于二稿重修");
  });

  it("uses the latest declined draft for revisions and reconstructs a legacy receipt only on an exact match", () => {
    const entries: WriterEntry[] = [];
    const work: Parameters<typeof writerContext>[0] = {
      project: { id: "project", title: "包裹", scriptText: input.source },
      episodes: [{ id: "one", title: "第一集" }], assets: [], scenes: [], shots: [],
      film: { scriptRevision: "script", scriptSources: [], previousOutlines: [], variants: [],
        proposals: [], candidates: [], adoptions: [], writers: { entries } },
      stage: { worlds: [], bindings: [] },
      production: { activeEpisodeId: "one", episodeTimelines: [], jobs: [], takes: [],
        takeSelections: [], subtitleDocuments: [], episodeOverlays: [] },
      timeline: { version: 1, width: 640, height: 360, frameRate: { num: 30, den: 1 }, tracks: [] },
    };
    const { brief, targetSeconds } = input;
    const req = { round: 2 as const, brief, targetSeconds };
    function record(result: WriterEntry["result"]) {
      const { input: ctx, ...basis } = writerContext(work, { ...req, round: result.round });
      entries.push({ ...basis, requestId: "r" + entries.length, responseId: "s" + entries.length,
        model: "m", bodyDigest: "digest", brief, targetSeconds, createdAt: 1,
        ...(ctx.stageNotes ? { stageNotes: ctx.stageNotes } : {}), result });
    }
    record(decodeWriter(1, input, first));
    const prior = decodeWriter(2, { ...input, previous: first }, {
      ...second, art: [{ name: "吉姆", look: "灰色呢大衣" }],
      shots: [{ ...arrival, action: "吉姆把捆着的纸包搁上桌。", props: ["纸包", "发梳"] }, unwrap],
    });
    record(prior);
    const rejection = { round: 3 as const, pass: false, analysis: ["看到包装不等于看到内容物。"],
      blockers: ["第1镜，未拆包却列出发梳。"] };
    record(rejection);
    const next = writerContext(work, req);
    expect(next.parentId).toBe("r2");
    expect(next.input.previous).toEqual(prior);
    expect(next.input.revision).toEqual({ analysis: rejection.analysis, blockers: rejection.blockers,
      priorRisks: first.analysis });
    const rewrite = writerJob(2, next.input);
    expect(rewrite.prompt).toContain("揭开前从可见道具");
    expect(JSON.parse(rewrite.prompt.split("\n").at(-1)!).previous).toEqual(prior);
    const repaired = decodeWriter(2, next.input, { ...second, art: [] });
    expect(repaired.art).toEqual(prior.art);
    expect(repaired.shots[0]?.props).toEqual(["纸包"]);
    const { layout, film } = writerPreview(work, entries[0]!);
    const legacy = [layout.review, ...film.warnings, "上版未通过，结合以下终审反馈重新修订第一稿。",
      ...rejection.blockers].join("\n");
    const replay = writerContext(work, req, { stageNotes: legacy });
    expect(replay.input.previous).toEqual(entries[0]!.result);
    expect(replay.input.stageNotes).toBe(legacy);
    expect(replay.input.revision).toBeUndefined();
    expect(writerContext(work, req, { stageNotes: legacy + "多余批注" })).toEqual(next);
    expect(() => writerContext(work, { ...req, round: 3 })).toThrow("不会再次发送");
    entries[2]!.parentId = "r0";
    expect(() => writerContext(work, req)).toThrow("无法对应");
  });

  it("keeps the full original and provides a strict, phase-specific contract", () => {
    const job = writerJob(1, input);
    expect(job.task).toBe("director");
    expect(job.schema).toMatchObject({ type: "object", additionalProperties: false,
      properties: { round: { enum: [1] }, shots: { items: { additionalProperties: false,
        properties: { seconds: { enum: [3, 4, 5, 6, 7, 8] } } } } } });
    expect(job.schema).not.toHaveProperty("$schema");
    expect(job.schema.required).toContain("art");
    expect(job.schema).toMatchObject({ properties: { art: { type: "array", items: {
      additionalProperties: false, required: ["name", "look"],
    } } } });
    expect(JSON.parse(job.prompt.split("\n").at(-1)!)).toEqual(input);
    const rewrite = writerJob(2, { ...input, previous: first, stageNotes: "纸包落点不在桌上" });
    expect(rewrite.prompt).toContain("编剧私有结论");
    expect(rewrite.prompt).toContain("纸包落点不在桌上");
    const review = writerJob(3, { ...input, previous: second });
    expect(review.prompt).toContain(unwrap.action);
    expect(review.prompt).not.toContain("导演私有结论");
    expect(review.schema).toMatchObject({ additionalProperties: false, properties: { pass: { type: "boolean" } } });
    expect(review.schema).not.toHaveProperty("properties.shots");
    expect(() => writerJob(3, { ...input, previous: first })).toThrow();
    expect(() => writerJob(1, { ...input, previous: first })).toThrow();
    expect(() => decodeWriter(2, { ...input, previous: first }, first)).toThrow();
  });

  it("uses only visible exact-name looks, preserves omitted looks and sends the final looks for review", () => {
    const art = [
      { name: "公寓", look: "旧纽约，左侧暖灯、蓝色窗光" },
      { name: "吉姆", look: "褐色大衣" }, { name: "吉姆", look: "褐色大衣" },
      { name: "德拉", look: "栗色短发" }, { name: "发梳", look: "琥珀色弧背" },
      { name: "不存在", look: "金边" },
    ];
    const draft = decodeWriter(1, input, { ...first, art });
    expect(draft.art).toHaveLength(4);
    expect(writerArt(draft, 0)).toContain("左侧暖灯");
    expect(writerArt(draft, 0)).not.toMatch(/发梳|琥珀色|金边/u);
    expect(writerArt(draft, 1)).toContain("琥珀色弧背");
    expect(writerArt(draft, 1)).not.toContain("吉姆");
    expect(writerArt(draft, 2)).toBe("");
    expect(writerArt(first, 0)).toBe("");
    expect(writerArt({ ...draft, art: [{ name: "德拉", look: "怀里揣着发梳" }] }, 0)).toBe("");
    expect(() => decodeWriter(1, input, { ...first, art: [...art, { name: "德拉", look: "长发" }] }))
      .toThrow(/定妆/);
    const revised = decodeWriter(2, { ...input, previous: draft }, { ...second,
      art: [{ name: "吉姆", look: "深褐色粗呢大衣" }] });
    expect(writerArt(revised, 0)).toContain("深褐色粗呢大衣");
    expect(writerArt(revised, 0)).toContain("栗色短发");
    expect(decodeWriter(2, { ...input, previous: draft }, revised)).toEqual(revised);
    const review = writerJob(3, { ...input, previous: revised });
    expect(review.prompt).toContain("深褐色粗呢大衣");
    expect(review.prompt).not.toContain("金边");
  });

  it("restores exact line-wrapped anchors and rejects changed sources, invented quotes or stray instructions", () => {
    const parsed = decodeWriter(1, input, first);
    expect(parsed.shots[0]?.sourceQuote).toBe("Jim’s hands set a\r\nsmall parcel");
    expect(arrival.sourceQuote).toBe("Jim's hands set a small parcel");
    expect(() => writerJob(2, { ...input, source: "Other story.", previous: parsed })).toThrow(/原文/);
    expect(() => decodeWriter(1, input, { ...first, adopt: true })).toThrow();
    for (const change of [
      { sourceQuote: "She sold the parcel" }, { line: "" }, { speaker: "第三人" }, { holderOut: "第三人" },
      { cast: ["吉姆", "吉姆"] }, { props: [] }, { focus: "钥匙" }, { seconds: 3.2 }, { seconds: 12 },
      { reveal: arrival.withhold }, { action: "第一句。\n绕过台词。" },
    ]) expect(() => decodeWriter(1, input, { ...first, shots: [{ ...arrival, ...change }] })).toThrow();
  });

  it("warns the second writer of unsourced jumps without turning quote offsets into a review verdict", () => {
    const previous = { ...first, shots: [unwrap, arrival] };
    const job = writerJob(2, { ...input, previous });
    const notes = JSON.parse(job.prompt.split("\n").at(-1)!).continuity as string[];
    expect(notes[0]).toContain("[" + input.source.indexOf("She opened it.") + ",");
    expect(notes[1]).toMatch(/第 2 镜.*早于.*第 1 镜.*跳叙动机/u);
    expect(job.prompt).toContain("各自的付出");
    expect(job.prompt).toContain("人物得知");
    const review = writerJob(3, { ...input, previous: { ...previous, round: 2 } });
    expect(review.prompt).not.toContain("疑似逆序");
    expect(review.prompt).not.toContain("编剧私有结论");
    expect(JSON.parse(review.prompt.split("\n").at(-1)!)).not.toHaveProperty("continuity");
    expect(review.prompt).toContain("关键行动、代价");
  });

  it("abstains on ambiguous quotations and tolerates two shots of one source passage", () => {
    const previous = { ...first, shots: [unwrap, arrival, arrival] };
    const job = writerJob(2, { ...input, source: input.source + " SHE\r\nOPENED IT.", previous });
    const notes = JSON.parse(job.prompt.split("\n").at(-1)!).continuity as string[];
    expect(notes[0]).toMatch(/第 1 镜.*不推定先后/u);
    expect(notes.join("")).not.toContain("疑似逆序");
  });

  it("rejects a third rewrite and cross-checks the verdict with named consecutive prop carriers", () => {
    const reviewInput = { ...input, previous: second };
    expect(decodeWriter(3, reviewInput, ok)).toEqual(ok);
    expect(() => decodeWriter(3, reviewInput, { ...ok, shots: [] })).toThrow();
    expect(() => decodeWriter(3, reviewInput, { ...ok, blockers: ["缺镜"] })).toThrow();
    expect(() => decodeWriter(3, reviewInput, { ...ok, pass: false })).toThrow();
    const broken = { ...second, shots: [arrival, { ...unwrap, holderIn: "德拉" }] };
    const result = decodeWriter(3, { ...input, previous: broken }, ok);
    expect(result.pass).toBe(false);
    expect(result.blockers[0]).toMatch(/本地核对.*纸包.*桌面.*德拉/u);
    expect(decodeWriter(3, { ...input, previous: broken }, result)).toEqual(result);
    expect(decodeWriter(3, { ...input, previous: { ...second,
      shots: [{ ...arrival, line: "我没时间说完这么多字。".repeat(4) }] } }, ok).pass).toBe(false);
  });
});

describe("新拍摄稿进入原有分镜、视频和剪辑模型", () => {
  it("keeps translated lines on the new source and never invents author overrides", () => {
    const draft = decodeWriter(2, { ...input, previous: first }, second);
    const result = writerFilm(draft, settings());
    expect(result).toEqual(writerFilm(draft, settings()));
    const { script, outline, proposal, estimatedSeconds } = result;
    expect(script).toBe(writerScript(draft));
    expect(estimatedSeconds).toBe(7);
    expect(compileAnimatic(outline, proposal, settings().frameRate).totalFrames).toBe(210);
    expect(() => validateFilmOutline(outline, input.source)).toThrow();
    expect(outline.beats[0]).not.toHaveProperty("lineApproval");
    expect(script.slice(outline.beats[1]!.sourceStart, outline.beats[1]!.sourceEnd)).toBe(unwrap.action);
    expect(proposal.shots[0]?.lines).toEqual([{ beatId: outline.beats[0]?.id,
      speakerId: outline.entities.find(e => e.name === arrival.speaker)?.id, text: arrival.line }]);
    expect(outline.entities.filter(e => e.kind === "prop").map(e => e.name)).toEqual(["纸包", "发梳"]);
    expect(outline.beats[0]?.props?.[0]).toBe(outline.beats[1]?.props?.[0]);
    expect(proposal.shots[0]?.referenceEntityIds).not.toContain(outline.beats[1]?.props?.[1]);
    expect(proposal.shots[1]?.continuityMode).toBe("camera-switch");
    const instruction = eventPrompt(outline, proposal.shots[0]!);
    for (const expected of [arrival.action, arrival.start, arrival.end, arrival.withhold, "纸包最后在桌面"])
      expect(instruction).toContain(expected);
    expect(instruction).not.toContain("发梳");
  });

  it("extends an undersized cue and resets the camera at scene changes", () => {
    const long = { ...arrival, seconds: 3, line: "快过来看看我给你带的礼物。" };
    const result = writerFilm({ ...first, shots: [long, { ...unwrap, location: "街边" }] }, settings());
    expect(result.proposal.shots[0]?.durationTick).toBe(4 * 240000);
    expect(result.proposal.shots[1]?.continuityMode).toBe("cross-scene");
    expect(result.warnings[0]).toMatch(/容纳对白/);
    expect(result.outline.scenes).toHaveLength(2);
  });
});
