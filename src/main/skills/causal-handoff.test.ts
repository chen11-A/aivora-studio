import { describe, expect, it } from "vitest";
import { buildScreenplayWritingPrompt } from "../../shared/screenplay-writing";
import { ACTION_POLISH_SYSTEM_PROMPT, buildOfflineActionPolish } from "./action-polish";
import { DIRECTOR_SYSTEM_PROMPT } from "./director-prompt";
import { PERFORMANCE_SHEET_SYSTEM_PROMPT } from "./performance-sheet-profiles";

describe("关键因果从剧本交接到镜头执行", () => {
  it("编剧、导演、动作精修各自保留关键因果，不让相似画面暗示错误原因", () => {
    const prompt = buildScreenplayWritingPrompt("以动作交代封魂", 45, "冷青灰国漫");
    expect(prompt).toContain("被迫和主动不能混写");
    expect(prompt).toContain("不得暗示前一个物件或动作造成下一场事件");
    expect(DIRECTOR_SYSTEM_PROMPT).toContain("被迫不拍成主动");
    expect(DIRECTOR_SYSTEM_PROMPT).toContain("不能让主体沉在黑里");
    expect(PERFORMANCE_SHEET_SYSTEM_PROMPT).toContain("先拍触发");
    expect(PERFORMANCE_SHEET_SYSTEM_PROMPT).toContain("首帧参考里不可辨认");
    expect(ACTION_POLISH_SYSTEM_PROMPT).toContain("不把被迫改成主动");
  });

  it("精修不能丢掉多拍动作结尾，不能擅自改成近景跟拍或定格", () => {
    const cues = [
      "少年在画面左侧，黑鸦在右侧石沿。",
      "画外传来一声响。",
      "细光先从画框右侧收紧。",
      "魂影随后被拉离原处。",
      "细光熄灭，黑鸦睁眼，人身仍在左侧。",
    ];
    const shot = { id: "s11", title: "封魂", visualPrompt: cues.join(""),
      characterAssetIds: [], keyBeatReason: "", scale: "远景", cameraMove: "固定", durationSec: 9 } as const;
    const result = buildOfflineActionPolish({ ...shot, characterAssetIds: [] }, []);
    expect(result.actionBeats).toHaveLength(3);
    for (const cue of cues) expect(result.actionBeats.join("")).toContain(cue);
    expect(result.suggestedScale).toBe("远景");
    expect(result.suggestedCameraMove).toBe("固定");
    expect(result.suggestedDurationSec).toBe(9);
  });

  it("静态或微动作不被补成发力和受击", () => {
    const result = buildOfflineActionPolish({ id: "s24", title: "停顿",
      visualPrompt: "李七夜停一下，再抬眼。", characterAssetIds: [],
      keyBeatReason: "", scale: "近景", cameraMove: "固定", durationSec: 4 }, []);
    expect(result.actionBeats.join("")).toContain("李七夜停一下，再抬眼。");
    expect(result.actionBeats.join("")).not.toMatch(/发力|受击/);
  });
});
