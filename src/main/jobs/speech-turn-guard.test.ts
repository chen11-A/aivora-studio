import { describe, expect, it } from "vitest";
import { sourceDialogueConflict, speechTurnBlockingReason } from "./speech-turn-guard";

describe("speech turn guard", () => {
  it("blocks explicit multi-speaker turns and same-paragraph exchanges", () => {
    const shot = {
      dialogue: "去哪？回家。",
      speaker: "林晚",
      sourceSpan: { paragraphStart: 0, paragraphEnd: 0 },
      dialogueTurns: [],
    };
    const script = "林晚问：“去哪？”沈砚答：“回家。”";
    expect(speechTurnBlockingReason(shot, script, ["林晚", "沈砚"])).toBeTruthy();
    expect(
      speechTurnBlockingReason(
        {
          ...shot,
          sourceSpan: null,
          dialogueTurns: [
            { id: "1", speaker: "林晚", text: "去哪？" },
            { id: "2", speaker: "沈砚", text: "回家。" },
          ],
        },
        "",
        [],
      ),
    ).toBeTruthy();
    expect(speechTurnBlockingReason({ ...shot, sourceSpan: null, dialogueTurns: [] }, "", [])).toBeNull();
  });

  it("detects a reversed fact and a wrong speaker without rejecting an unchanged line", () => {
    const line = "我亲眼看到那辆蓝色卡车没有驶进东门，天亮以后我们一起向警察作证。";
    const shot = { dialogue: line, speaker: "林晚", sourceSpan: { paragraphStart: 0, paragraphEnd: 0 } };
    const script = `林晚：${line}`;
    expect(sourceDialogueConflict(shot, script, ["林晚", "沈砚"])).toBeNull();
    expect(
      sourceDialogueConflict({ ...shot, dialogue: line.replace("没有", "已经") }, script, ["林晚", "沈砚"]),
    ).toBeTruthy();
    expect(sourceDialogueConflict({ ...shot, speaker: "沈砚" }, script, ["林晚", "沈砚"])).toBeTruthy();
    expect(
      speechTurnBlockingReason(
        { ...shot, dialogue: line.replace("没有", "已经"), dialogueTurns: [] },
        script,
        ["林晚", "沈砚"],
        true,
      ),
    ).toBeNull();
    expect(
      speechTurnBlockingReason({ ...shot, speaker: "沈砚", dialogueTurns: [] }, script, ["林晚", "沈砚"], true),
    ).toBeTruthy();
  });

  it("validates each original speaker and line before enabling multi-turn dispatch", () => {
    const script = "林晚问：“去哪？”沈砚答：“回家。”";
    const shot = {
      dialogue: "去哪？回家。",
      speaker: "林晚",
      sourceSpan: { paragraphStart: 0, paragraphEnd: 0 },
      dialogueTurns: [
        { id: "1", speaker: "林晚", text: "去哪？" },
        { id: "2", speaker: "沈砚", text: "回家。" },
      ],
    };
    expect(speechTurnBlockingReason(shot, script, ["林晚", "沈砚"], false, true)).toBeNull();
    const wrong = {
      ...shot,
      dialogueTurns: [shot.dialogueTurns[0]!, { ...shot.dialogueTurns[1]!, speaker: "林晚" }],
    };
    expect(speechTurnBlockingReason(wrong, script, ["林晚", "沈砚"], true, true)).toMatch(/说话人/);
    const changed = {
      ...shot,
      dialogueTurns: [shot.dialogueTurns[0]!, { ...shot.dialogueTurns[1]!, text: "不回家。" }],
    };
    expect(speechTurnBlockingReason(changed, script, ["林晚", "沈砚"], false, true)).toMatch(/改编/);
    expect(speechTurnBlockingReason(changed, script, ["林晚", "沈砚"], true, true)).toBeNull();
  });
});
