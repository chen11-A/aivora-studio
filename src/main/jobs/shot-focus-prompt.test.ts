import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { resolveShotAntiDriftRules, buildShotEndFramePrompt, buildAudioMouthContract } from "../../shared/prompt-compiler";
import { distillMotionOnlyVideoPrompt } from "../../shared/prompt-distiller";
import { ProjectStore } from "../storage/project-store";
import { visualFocusConflict } from "../../shared/shot-focus";

it("keeps hand-and-letter shots, unknown subjects and explicit facial closeups distinct", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "aivora-focus-"));
  const store = new ProjectStore(dir);
  try {
    const ws = store.createProject({ name: "对焦", aspectRatio: "9:16" });
    const prompt = "指尖压着书页，揭开当前页露出信角，指尖先碰纸再抽出一部分；画面不出现脸。";
    for (const scale of ["中景", "近景", "特写"] as const) {
      const shot = { ...ws.shots[0]!, scale, visualPrompt: prompt };
      const locks = resolveShotAntiDriftRules(ws, shot).positiveLocks.join(" ");
      const distilled = distillMotionOnlyVideoPrompt({ visualPrompt: prompt, hasLockedFirstFrame: true });
      expect(locks + distilled + buildShotEndFramePrompt(ws, shot)).not.toMatch(/五官|眼睛|脸部骨相/);
      expect(buildAudioMouthContract(ws, shot, true)).toContain("自然环境底噪");
      expect(buildAudioMouthContract(ws, shot, true)).not.toContain("闭口");
      if (scale !== "中景") expect(locks).toContain("指尖");
    }
    const unknown = { ...ws.shots[0]!, scale: "特写" as const, visualPrompt: "缓慢移动，光线不变。" };
    expect(resolveShotAntiDriftRules(ws, unknown).positiveLocks.join(" ")).toContain("主体未明确");
    expect(resolveShotAntiDriftRules(ws, unknown).positiveLocks.join(" ")).not.toMatch(/眼睛|指尖/);
    const face = { ...unknown, visualPrompt: "人物面部特写，对焦眼睛，眼神望向窗外。" };
    expect(resolveShotAntiDriftRules(ws, face).positiveLocks.join(" ")).toContain("眼睛");
    const excludedFace = { ...unknown, visualPrompt: "不显示人物面部，画面主体未指定。" };
    expect(resolveShotAntiDriftRules(ws, excludedFace).positiveLocks.join(" ")).toContain("主体未明确");
    for (const visualPrompt of ["只有桌上的茶杯和茶水，没有人物，焦点停在杯沿。", "空房间无角色，对焦落在窗框。", "没有人物，雾气覆盖远山。爬升镜头。", "无人入画，对焦锁定门把手。" ]) {
      const object = { ...unknown, visualPrompt };
      const locks = resolveShotAntiDriftRules(ws, object).positiveLocks.join(" ");
      expect(locks).not.toMatch(/闭口|眼睛|指尖/);
      expect(buildAudioMouthContract(ws, object, true)).not.toContain("闭口");
      if (visualPrompt.includes("焦")) expect(locks).toContain("物体");
    }
    expect(visualFocusConflict("无人入画，对焦人物的眼睛。" )).toContain("无人入画");
    expect(visualFocusConflict("没有人物，不对焦眼睛，焦点停在杯沿。" )).toBeNull();
  } finally {
    store.closeAll();
    rmSync(dir, { recursive: true, force: true });
  }
});
