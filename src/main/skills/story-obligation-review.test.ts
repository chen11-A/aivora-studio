import { describe, expect, it } from "vitest";
import { buildScreenplayWritingPrompt, normalizeScreenplayDraft } from "../../shared/screenplay-writing";
import { collectStoryObligations } from "../../shared/story-obligations";
import { buildDirectorUserPrompt, buildOfflineDirectorProposal } from "./director-prompt";
import { reviewProposalAgainstScript } from "./script-reviewer";
import { splitNovelParagraphs } from "./screenwriter-outline";

// Original test text paraphrasing the editorial brief, not a quote from the novel.
const facts = ["李七夜的魂魄被困在阴鸦体内", "多个时代过去", "三鬼爷在河滩救起李七夜"] as const;
const brief = ["制作《帝霸》风格开场，按原作因果展开。", ...facts.map((f) => `【必保】${f}`)].join("\n");
const body = [
  "第一场 · 仙魔洞 · 内景 · 夜",
  `【必拍】${facts[0]}，人身倒在石地上。`,
  "第二场 · 九界山河 · 外景 · 跨时代",
  `【必拍】旁白：${facts[1]}。`,
  "阴鸦掠过山河，山间的城墙几度由新转旧。",
  "第三场 · 河滩 · 外景 · 黎明",
  `【必拍】${facts[2]}，李七夜睁开眼。`,
  "三鬼爷扶稳少年，两人望向上游。",
].join("\n");

describe("剧本必保事实交接与必拍事件审查", () => {
  it("不接受漏掉原作约束的草稿，保留场次、时长和必拍定位", () => {
    const prompt = buildScreenplayWritingPrompt(brief, 45, "冷青灰国漫");
    expect(prompt).toContain("不可省略的因果");
    expect(prompt).toContain("人物处境");
    expect(prompt).toContain(facts[0]);
    expect(() => normalizeScreenplayDraft(body.replace(facts[0], "李七夜转身离开"), brief, 45)).toThrow(facts[0]);
    expect(() => normalizeScreenplayDraft(body.replace(`【必拍】${facts[0]}`, facts[0]), brief, 45)).toThrow(facts[0]);
    const script = normalizeScreenplayDraft(body, brief, 45);
    expect(collectStoryObligations(splitNovelParagraphs(script, true)).map((b) => b.paragraphIndex)).toEqual([1, 3, 6]);
    expect(splitNovelParagraphs(script)[1]).toBe(`${facts[0]}，人身倒在石地上。`);
  });

  it("按分场交接上一场末态及本场原文编号，不带入别场必拍", () => {
    const script = normalizeScreenplayDraft(body, brief, 45);
    const paragraphs = splitNovelParagraphs(script, true);
    const prompt = buildDirectorUserPrompt({
      episodeTitle: "阴鸦归来", scriptText: paragraphs.slice(5).join("\n"),
      aspectRatio: "16:9", knownCharacters: ["李七夜", "三鬼爷"],
      paragraphOffset: 5, previousSceneTail: paragraphs[4],
    });
    expect(prompt).toContain("上一场末态（只作承接参考，不重复拍摄）");
    expect(prompt).toContain(paragraphs[4]);
    expect(prompt).toContain(`必拍 · 原文第 7 段：${facts[2]}`);
    expect(prompt).not.toContain(facts[0]);
  });

  it("用对应镜头的画面和对白审查，不让标题、原文摘录、同名事件串场蒙混通过", () => {
    const script = normalizeScreenplayDraft(body, brief, 45);
    const proposal = buildOfflineDirectorProposal("阴鸦归来", script);
    const review = () => reviewProposalAgainstScript({ proposal, scriptText: script }).issues
      .filter((issue) => issue.category === "missing_required_story_beat");
    expect(review()).toEqual([]);
    const cave = proposal.scenes[0]!.shots.find((s) => s.sourceSpan?.paragraphStart === 1)!;
    expect(cave.visualPrompt).not.toContain("【必拍】");
    cave.visualPrompt = "李七夜抬头，洞口掠过一只黑鸟。人身倒在石地上。";
    cave.title = facts[0]!;
    cave.sourceExcerpt = facts[0]!;
    proposal.scenes.at(-1)!.shots[0]!.visualPrompt += facts[0];
    expect(review().map((i) => i.paragraphIndex)).toEqual([1]);
    cave.visualPrompt = `${facts[0]}，人身倒在石地上。`;
    expect(review()).toEqual([]);
  });
});

const chain = ["带头羊少了一只", "牧童决定进洞找羊", "魂魄被困在黑鸦体内"];
const required = chain.map((beat) => `【必保】${beat}`).join("\n");
const render = (beats: string[]) => ["第一场 · 洞口 · 外景 · 夜", "风吹动羊群身上的铜铃，牧童又从头数了一遍。", ...beats.map((s) => "【必拍】" + s)].join("\n");

it("找羊动机和进洞决定不能缺失、倒置或用相似空镜替代", () => {
  for (const beat of chain.slice(0, 2)) {
    expect(() => normalizeScreenplayDraft(render(chain).replace(beat, "洞内风声响起"), required, 30)).toThrow(beat);
  }
  expect(() => normalizeScreenplayDraft(render([...chain].reverse()), required, 30)).toThrow("顺序");
  expect(normalizeScreenplayDraft(render(chain), required, 30)).toContain(chain[2]);
});

it("同一镜头内结果先于触发也应提示，顺序修正后解除", () => {
  const scriptText = render([chain.join("，")]);
  const proposal = buildOfflineDirectorProposal("洞口", scriptText);
  const beat = proposal.scenes[0]!.shots.find((s) => s.sourceSpan?.paragraphStart === 2)!;
  const review = () => reviewProposalAgainstScript({ proposal, scriptText }).issues
    .filter((issue) => issue.category === "missing_required_story_beat");
  beat.visualPrompt = [...chain].reverse().join("。");
  expect(review()).toHaveLength(1);
  beat.visualPrompt = chain.join("。");
  expect(review()).toHaveLength(0);
});
