import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { ProjectStore } from "../storage/project-store";
import { applyDirectorProposalToDb } from "./director-apply";
import { parseDirectorProposalJson } from "./director-prompt";
import { stampDirectorProposalSnapshot } from "./proposal-snapshot";
import { hasDialogueAdaptationApproval } from "../storage/dialogue-adaptation-approval";

it("原文否定被反转时，重算审片并等待作者明确确认改编", () => {
  const root = mkdtempSync(path.join(tmpdir(), "adaptation-")), projects = new ProjectStore(root);
  try {
    const script = "林晚：我亲眼看到那辆蓝色卡车没有驶进东门，天亮以后我们一起向警察作证。\n雨下得很大。";
    const ws = projects.createProject({ name: "改编", aspectRatio: "16:9", initialScript: script });
    const projectId = ws.project.id, episodeId = ws.episodes[0]!.id;
    const proposal = stampDirectorProposalSnapshot(ws, episodeId, parseDirectorProposalJson(JSON.stringify({ scenes: [{ title: "东门", summary: "证词", shots: [{ title: "证词", scale: "近景", cameraMove: "固定", durationSec: 3, visualPrompt: "林晚作证", dialogue: "我亲眼看到那辆蓝色卡车已经驶进东门，天亮以后我们一起向警察作证。", speaker: "林晚", subtitle: "", characters: ["林晚"], sourceSpan: { paragraphStart: 0, paragraphEnd: 0 } }] }] }), "测试"));
    expect(applyDirectorProposalToDb(projects, { projectId, episodeId, proposal }).ok).toBe(false);
    const accepted = applyDirectorProposalToDb(projects, { projectId, episodeId, proposal, allowDialogueAdaptation: true });
    expect(accepted.ok).toBe(true);
    projects.closeAll();
    const reopened = projects.openProject(projectId);
    const shot = reopened.shots[0]!;
    expect(hasDialogueAdaptationApproval(reopened, shot)).toBe(true);
    expect(hasDialogueAdaptationApproval(reopened, { ...shot, speaker: "别人" })).toBe(false);
    expect(hasDialogueAdaptationApproval({ ...reopened, episodes: reopened.episodes.map((ep) => ({ ...ep, scriptText: ep.scriptText + "变更" })) }, shot)).toBe(false);
  } finally { projects.closeAll(); rmSync(root, { recursive: true, force: true }); }
});

it("一般改编批准不能覆盖错误说话人", () => {
  const root = mkdtempSync(path.join(tmpdir(), "wrong-speaker-")), projects = new ProjectStore(root);
  try {
    const ws = projects.createProject({ name: "说话人", aspectRatio: "16:9", initialScript: "林晚：马上撤离。\n沈砚：收到信号。" });
    const projectId = ws.project.id, episodeId = ws.episodes[0]!.id;
    const proposal = stampDirectorProposalSnapshot(ws, episodeId, parseDirectorProposalJson(JSON.stringify({ scenes: [{ title: "警报", summary: "撤离", shots: [{ title: "撤离", scale: "近景", cameraMove: "固定", durationSec: 3, visualPrompt: "警报", dialogue: "马上撤离。", speaker: "沈砚", subtitle: "", characters: ["沈砚"], sourceSpan: { paragraphStart: 0, paragraphEnd: 0 } }] }] }), "测试"));
    const result = applyDirectorProposalToDb(projects, { projectId, episodeId, proposal, allowDialogueAdaptation: true });
    expect(result.ok).toBe(false);
    expect(result.message).toContain("说话人");
  } finally { projects.closeAll(); rmSync(root, { recursive: true, force: true }); }
});
