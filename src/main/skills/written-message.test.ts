import { describe, expect, it } from "vitest";
import { buildOfflineDirectorProposal } from "./director-prompt";
import { evaluateDirectorProposalGrounding, extractScriptDialogueLines } from "./director-grounding";
import { reviewProposalAgainstScript } from "./proposal-review";

const note = "小晚，这次，换我等你。";
const story = `林晚走进书店，取下旧书。翻页时，她读到了父亲的留言。“${note}”她低下头，带着书离开。`;
const proposalFor = () => buildOfflineDirectorProposal("旧书", story, { contentMode: "script" });

describe("纸面文字、发声证据和末镜的离开动作", () => {
  it("保留纸上原话，不为有标点的书面留言创建配音或对白字幕", () => {
    const proposal = proposalFor();
    const frames = proposal.scenes.flatMap(scene => scene.shots);
    expect(frames.map(s => s.visualPrompt).join("")).toContain(note);
    expect(frames.every(s => !s.dialogue && !s.subtitle && !s.speaker)).toBe(true);
    expect(proposal.grounding?.endingCovered).toBe(true);
    expect(proposal.grounding?.missingDialogues).toEqual([]);
  });
  it("保留明确说话、朗读、语音留言与同段的真实对白", () => {
    expect(extractScriptDialogueLines(`他看到纸条上写着“${note}”她说：“等一下。”`)).toEqual(["等一下。"]);
    expect(extractScriptDialogueLines(`她大声念出纸条上的字：“${note}”`)).toEqual([note]);
    expect(extractScriptDialogueLines(`她听到了父亲的语音留言。“${note}”`)).toEqual([note]);
    expect(extractScriptDialogueLines(`林晚说：“${note}”`)).toEqual([note]);
  });
  it("添加纸面原文作为台词须有发声来源", () => {
    const proposal = proposalFor();
    const shot = proposal.scenes[0]!.shots[0]!;
    shot.dialogue = note;
    shot.speaker = "旁白";
    expect(reviewProposalAgainstScript({ proposal, scriptText: story }).issues)
      .toContainEqual(expect.objectContaining({ severity: "error", category: "ungrounded_dialogue", message: expect.stringContaining("留言") }));
  });
  it.each(["她低下头，带着书没有离开。", "她低下头，带着伞离开。", "她低下头，停住。"])("错误或缺失动作不能满足结尾 %s", visual => {
    const p = proposalFor();
    p.scenes[0]!.shots.at(-1)!.visualPrompt = visual;
    expect(evaluateDirectorProposalGrounding(p, story).endingCovered).toBe(false);
  });
});
