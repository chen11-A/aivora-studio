import { describe, expect, it } from "vitest";
import { directorRunState } from "./director-run";
import type { WriterEntry } from "./writer-session";
import type { WriterDraft, WriterReview, WriterShot } from "./writers-room";

const shot: WriterShot = {
  title: "递礼物", location: "公寓", cast: ["德拉", "吉姆"], props: ["纸包"],
  action: "吉姆把纸包放在桌上。", speaker: "吉姆", line: "打开吧。", seconds: 6,
  camera: "朝门固定", framing: "medium", focus: "纸包", holderIn: "吉姆", holderOut: "桌面",
  start: "吉姆站在右边", end: "纸包留在桌上", reveal: "礼物到了", withhold: "不拆包",
  sourceQuote: "a small parcel",
};
const first: WriterDraft = { round: 1, shots: [shot], analysis: ["保留递礼物。"] };
const second: WriterDraft = { ...first, round: 2 };
const revised = (change: Partial<WriterShot>): WriterDraft => ({ ...second, shots: [{ ...shot, ...change }] });
const b = revised({ action: "吉姆把纸包递给德拉。", end: "德拉接过纸包。", holderOut: "德拉" });
const c = revised({ camera: "从德拉身后越肩拍摄" });
function review(...blockers: string[]): WriterReview {
  return { round: 3, analysis: ["核对了纸包的交接。"], pass: !blockers.length, blockers };
}
const failed = review("第1镜缺少放手。");

function chain(...results: WriterEntry["result"][]): WriterEntry[] {
  return results.map((result, i) => ({
    requestId: "q" + i, parentId: i === 0 ? null : "q" + (i - 1), responseId: "r" + i,
    brief: "礼物抵达", targetSeconds: 6, createdAt: i, model: "gpt", bodyDigest: "digest" + i,
    sourceId: "novel", episodeId: "episode", projectBasis: "basis", result,
  }));
}
function stopped(entries: WriterEntry[], passes: number) {
  const state = directorRunState(entries);
  expect(state).toMatchObject({ state: "blocked", passes });
  expect(state).not.toHaveProperty("next");
  expect(state.reason).toContain("保留原稿");
  expect(state.reason).toMatch(/？$/u);
  return state.reason;
}

describe("导演续写与复审", () => {
  it("keeps 1→2→3→2→3→2→3 and permits a third positive review without sending another step", () => {
    const entries = chain(first, second, failed, b, failed, c, review());
    const original = structuredClone(entries);
    const states = [1, 2, 3, 2, 3, 2, 3];
    const counts = [0, 0, 0, 1, 1, 2, 2];
    for (const [index, next] of states.entries())
      expect(directorRunState(entries.slice(0, index))).toMatchObject({ state: "run", next, passes: counts[index] });
    expect(directorRunState(entries)).toMatchObject({ state: "ready", passes: 3 });
    expect(directorRunState(entries)).not.toHaveProperty("next");
    expect(entries).toEqual(original);
  });

  it("reads old drafts without art and uses a repaired result, not its superseded invalid receipt", () => {
    const entries = chain(first, second, review());
    entries[0]!.quoteRepair = { original: { round: 1, received: {}, invalid: "短引" }, changes: [] };
    expect(directorRunState(entries)).toMatchObject({ state: "ready", passes: 1 });
  });

  it("counts final reviews only and asks for a decision on the last blocker after three failures", () => {
    const reason = stopped(chain(first, second, failed, b, review("第1镜动作不清"), c, review("纸包无来处")), 3);
    expect(reason).toContain("三次终审");
    expect(reason).toContain("纸包无来处");
  });

  it("detects unchanged footage even after new analysis, captions, citations and look list order", () => {
    const art = [{ name: "吉姆", look: "深色风衣" }, { name: "纸包", look: "黄纸包扎" }];
    const previous = { ...second, art };
    const next = { ...revised({ title: "放下礼物", sourceQuote: "a parcel" }),
      analysis: ["重新陈述交接意图。"], art: [...art].reverse() };
    const entries = chain(first, previous, review("第1镜缺少放手。", "检查手别"), next,
      { ...review("检查手别。", "第 １ 镜缺少放手"), analysis: ["重新分析。"] });
    expect(stopped(entries, 2)).toContain("拍摄稿未变");
    expect(next.art[0]!.name).toBe("纸包");
  });

  it("allows re-review after one rejection and does not infer a loop from a different issue alone", () => {
    const history = chain(first, second, failed, { ...second, art: [] }, review("第1镜造型变化"));
    expect(directorRunState(history.slice(0, 4))).toMatchObject({ state: "run", next: 3, passes: 1 });
    expect(directorRunState(history)).toMatchObject({ state: "run", next: 2, passes: 2 });
    expect(stopped(chain(first, second, failed, { ...second, art: [] }, failed), 2)).toContain("缺少放手");
  });

  it("compares the actual performance, voices, timing, blocking, look and camera, not just the problem", () => {
    const variations: WriterDraft[] = [
      revised({ action: "吉姆松开纸包。" }), revised({ speaker: "德拉" }), revised({ line: "送给你。" }),
      revised({ seconds: 7 }), revised({ cast: ["吉姆", "德拉"] }), revised({ holderOut: "德拉" }),
      revised({ framing: "close" }), revised({ end: "德拉接住纸包。" }),
      { ...second, art: [{ name: "纸包", look: "蓝色包纸" }] },
    ];
    for (const draft of variations)
      expect(directorRunState(chain(first, second, failed, draft, failed))).toMatchObject({
        state: "run", next: 2, passes: 2,
      });
  });

  it("does not spend another review on a return to an earlier rejected A after filming plan B", () => {
    const entries = chain(first, second, failed, b, review("缺交接镜头"), { ...second, analysis: ["改回原动作。"] });
    expect(stopped(entries, 2)).toContain("循环");
  });

  it("rejects a broken parent, duplicate request, skipped round and post-success rewrite", () => {
    const entries = chain(first, second, failed);
    for (const change of [{ parentId: "wrong" }, { requestId: "q0" }, { sourceId: "changed" }, { episodeId: "other" },
      { brief: "改拍后续" }, { projectBasis: "new" }, { targetSeconds: 8 }]) {
      stopped([entries[0]!, { ...entries[1]!, ...change }, entries[2]!], 0);
    }
    stopped(chain(first, review()), 0);
    stopped(chain(first, second, review(), b), 1);
    stopped(chain(first, second, failed, failed), 1);
  });

  it("stops on invalid receipts, missing shots, malformed art and contradictory verdicts", () => {
    stopped(chain(first, { round: 2, invalid: "引句不符", received: {} }), 0);
    stopped(chain(first, second, failed, { round: 2, invalid: "需核对", received: null }), 1);
    stopped(chain(first, { ...second, shots: [] }), 0);
    stopped(chain(first, revised({ seconds: NaN })), 0);
    stopped(chain(first, revised({ speaker: "" })), 0);
    stopped(chain(first, { ...second, art: [{ name: "纸包", look: "" }] }), 0);
    stopped(chain(first, { ...second, shots: [null] } as unknown as WriterDraft), 0);
    stopped(chain(first, second, { ...failed, pass: true }), 0);
    stopped(chain(first, second, { ...review(), pass: false }), 0);
    stopped(chain(first, second, { ...review(), analysis: [] }), 0);
    stopped(chain(first, second, review("  ")), 0);
  });
});
