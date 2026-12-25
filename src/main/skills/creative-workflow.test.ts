import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildSeamVisualReviewUpdate, auditEpisodeSeamsContinuity } from "../../shared/seam-continuity-audit";
import { normalizeScreenplayDraft, screenplayTargetSeconds } from "../../shared/screenplay-writing";
import { runEpisodeContentAndSubtitleQc } from "../media/content-qc";
import { ProjectStore } from "../storage/project-store";
import { inferVideoPlanMode, resolveParagraphSpeaker } from "./cast-extractor";
import { applyScreenwriterOutlineToDb } from "./director-apply";
import { extractScriptDialogueLines } from "./director-grounding";
import { buildOfflineDirectorProposal } from "./director-prompt";
import { buildScreenwriterOutline } from "./screenwriter-outline";
import { DirectorService } from "./director-service";
import { probeFfmpegStatus, runMediaBinary } from "../media/ffmpeg-locator";
import * as paidText from "../jobs/paid-text-service";
import type { GlobalConfigStore } from "../storage/global-store";
import type { OAuthManager } from "../auth/auth-manager";

const brief = "请写一段国漫短剧：少年在雨里登上石桥，从河滩听见远方的呼喊。";
const body = [
  "第一章 · 候鸟",
  "第一场 · 古石桥 · 外景 · 夜",
  "沈青抓紧桥栏，翻上风口。远处风带着雨冲进桥洞。",
  "一只阴鸦振翅飞出，贴着桥面朝东掠过。",
  "第二场 · 河滩 · 外景 · 夜",
  "三鬼爷：“扶稳，我来拉你。”",
  "三鬼爷将沈青扶起，沈青撑起半身，湿衣落下水滴。",
  "沈青没有追问，视线转回上游。他把手收回袖中，仍留在河滩。",
].join("\n\n");

const stores: [ProjectStore, string][] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const [store, root] of stores.splice(0)) {
    store.closeAll();
    rmSync(root, { recursive: true, force: true });
  }
});

function fixture() {
  const dir = mkdtempSync(path.join(tmpdir(), "aivora-creative-"));
  const store = new ProjectStore(dir);
  stores.push([store, dir]);
  const ws = store.createProject({ name: "续拍回归", aspectRatio: "16:9" });
  const projectId = ws.project.id;
  const episodeId = ws.episodes[0]!.id;
  store.updateEpisode({ projectId, episodeId, scriptText: body });
  const outline = buildScreenwriterOutline({ rawText: body });
  const applied = applyScreenwriterOutlineToDb(store, { projectId, outline, replaceEpisodeId: episodeId });
  expect(applied.ok).toBe(true);
  const scenes = store.openProject(projectId).scenes;
  expect(outline.episodes[0]!.scenes.map((x) => x.title)).toHaveLength(2);
  expect(scenes.map((x) => x.title)).toHaveLength(2);
  const seeded = store.openProject(projectId).shots;
  const shots = scenes.map((scene) => seeded.find((shot) => shot.sceneId === scene.id) ?? store.createShot({ projectId, episodeId, sceneId: scene.id }));
  return { store, projectId, episodeId, shots, outline };
}

describe("创意到可交付的真实工作流", () => {
  it("rejects an echoed creative brief; stores target separately from scene and dialogue bodies", () => {
    expect(() => normalizeScreenplayDraft(brief, brief, 180)).toThrow("没有得到完整剧本");
    expect(extractScriptDialogueLines(brief)).toEqual([]);
    expect(extractScriptDialogueLines("请写国漫《帝霸》三分钟开场：李七夜回到河滩。")).toEqual([]);
    const script = normalizeScreenplayDraft(body, brief, 32);
    const draft = buildScreenwriterOutline({ rawText: script });
    expect(screenplayTargetSeconds(draft.episodes[0]!.scriptText)).toBe(32);
    expect(draft.episodes[0]!.scenes[0]!.locationName).toBe("古石桥");
    expect(extractScriptDialogueLines(script)).toEqual(["扶稳，我来拉你。"]);
    const plan = buildOfflineDirectorProposal("第一集", script);
    expect(plan.scenes.flatMap((s) => s.shots).reduce((n, s) => n + s.durationSec, 0)).toBe(32);
    expect(buildOfflineDirectorProposal("第一集", normalizeScreenplayDraft(body, brief, 180)).grounding?.ok).toBe(false);
  });

  it("keeps a numbered role, rejects negated speech, and sends real motion to video", () => {
    const plan = buildOfflineDirectorProposal("第一集", body);
    const shots = plan.scenes.flatMap((s) => s.shots);
    expect(plan.assets.map((a) => a.name)).toContain("三鬼爷");
    expect(shots.find((s) => s.dialogue.includes("扶稳"))?.speaker).toBe("三鬼爷");
    expect(shots.at(-1)?.dialogue).toBe("");
    expect(shots.find((s) => s.visualPrompt.includes("振翅"))?.videoPlanMode).toBe("paid_video");
    expect(shots.find((s) => s.visualPrompt.includes("扶起"))?.videoPlanMode).toBe("paid_video");
    expect(inferVideoPlanMode({ cameraMove: "固定", dialogue: "", scale: "远景", visualPrompt: "海面安静，没有碰撞。" })).toBe("still_motion");
    expect(resolveParagraphSpeaker("沈青没有追问，视线转回上游。", ["沈青"]).dialogue).toBe("");
    expect(resolveParagraphSpeaker("沈青望见石灯边有一道还亮着的符痕，拉住宽袖不再出手，说：“到此为止。”", ["沈青"]).speaker).toBe("沈青");
  });

  it("keeps visible approach, seated blocking and gaze beats out of static animation", () => {
    const shots = buildOfflineDirectorProposal("第一集", [
      "第一场 · 仙魔洞 · 内景 · 夜",
      "暗处的鸦眼往前一步，露出漆黑的羽翼。地面暗金纹路从外圈向内闭合。李七夜退了一步。",
      "第二场 · 河滩 · 外景 · 夜",
      "三鬼爷先将湿衣角从水里提出来，才在他右侧坐下。少年依旧躺在卵石上。",
      "李七夜顺着水声望向上游。他没有起身。老人的葫芦碰了一下卵石。",
      "三鬼爷看了他一眼，指尖停在葫芦口。水从两人脚边往下游流。",
      "河滩没有人起身。岩石安静地立在远处。",
    ].join("\n\n")).scenes.flatMap((scene) => scene.shots);
    for (const action of ["往前一步", "坐下", "望向上游", "看了他一眼"]) {
      expect(shots.find((shot) => shot.visualPrompt.includes(action))?.videoPlanMode, action).toBe("paid_video");
    }
    expect(shots.find((shot) => shot.visualPrompt.includes("没有人起身"))?.videoPlanMode).toBe("still_motion");
  });

  it("uses the configured text route for a preview only and checks edits before and after generation", async () => {
    const { store, projectId, episodeId } = fixture();
    const original = store.openProject(projectId).episodes[0]!.scriptText;
    const call = vi.spyOn(paidText, "runBudgetedTextModelCall").mockResolvedValue({
      ok: true, rawText: body, providerSummary: "fixture",
    });
    const director = new DirectorService(store, {} as GlobalConfigStore, {} as OAuthManager);
    const args = { projectId, episodeId, brief, targetSec: 180, expectedScriptText: original };
    const draft = await director.proposeScreenplayDraft(args);
    expect(draft.ok).toBe(true);
    expect(screenplayTargetSeconds(draft.scriptText!)).toBe(180);
    expect(call).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      projectId, maxOutputTokens: 6144, userPrompt: expect.stringContaining("180 秒"),
    }));
    expect(store.openProject(projectId).episodes[0]!.scriptText).toBe(original);
    expect((await director.proposeScreenplayDraft({ ...args, expectedScriptText: "旧版本" })).ok).toBe(false);
    expect(call).toHaveBeenCalledTimes(1);
    call.mockImplementationOnce(async () => {
      store.updateEpisode({ projectId, episodeId, scriptText: "其他窗口的新稿" });
      return { ok: true, rawText: body, providerSummary: "fixture" };
    });
    expect((await director.proposeScreenplayDraft(args)).ok).toBe(false);
    expect(store.openProject(projectId).episodes[0]!.scriptText).toBe("其他窗口的新稿");
  });

  it("adapts the persisted episode body without requiring a second paste and refuses oversized input before contacting the provider", async () => {
    const { store, projectId, episodeId } = fixture();
    const source = "旧宅失火后，祖母把唯一的铜铃交给少年。三年后，少年循铃声回到渡口，才发现摆渡人认得祖母。";
    store.updateEpisode({ projectId, episodeId, scriptText: source });
    const call = vi.spyOn(paidText, "runBudgetedTextModelCall").mockResolvedValue({
      ok: true, rawText: body, providerSummary: "fixture",
    });
    const director = new DirectorService(store, {} as GlobalConfigStore, {} as OAuthManager);
    const args = { projectId, episodeId, brief: "", targetSec: 60, expectedScriptText: source };
    expect((await director.proposeScreenplayDraft(args)).ok).toBe(false);
    expect((await director.proposeScreenplayDraft({ ...args, adaptEpisodeText: true })).ok).toBe(true);
    const request = call.mock.calls[0]![1];
    expect(request.userPrompt).toContain(`【本集原文（仅供改编）】\n${source}`);
    const tooLong = source.repeat(600);
    store.updateEpisode({ projectId, episodeId, scriptText: tooLong });
    expect((await director.proposeScreenplayDraft({
      ...args, expectedScriptText: tooLong, adaptEpisodeText: true,
    })).message).toContain("原文没有截断");
    expect(call).toHaveBeenCalledTimes(1);
    expect(store.openProject(projectId).episodes[0]!.scriptText).toBe(tooLong);
  });

  it("preserves two different scenes on identical outline apply and rejects a changed outline atomically", () => {
    const { store, projectId, episodeId, outline } = fixture();
    const before = store.openProject(projectId);
    const args = { projectId, replaceEpisodeId: episodeId, expectedScriptText: before.episodes[0]!.scriptText };
    expect(applyScreenwriterOutlineToDb(store, { ...args, outline }).ok).toBe(true);
    const after = store.openProject(projectId);
    expect(after.shots.map((s) => s.sceneId)).toEqual(before.shots.map((s) => s.sceneId));
    expect(new Set(after.shots.map((s) => s.sceneId)).size).toBe(2);
    const changed = buildScreenwriterOutline({ rawText: body.replace("河滩", "观风台") });
    expect(applyScreenwriterOutlineToDb(store, { ...args, outline: changed }).ok).toBe(false);
    expect(store.openProject(projectId).assets.map((s) => s.id)).toEqual(before.assets.map((s) => s.id));
  });

  it("cannot write a screenplay draft over a newer edit", () => {
    const { store, projectId, episodeId } = fixture();
    const original = store.openProject(projectId).episodes[0]!.scriptText;
    store.updateEpisode({ projectId, episodeId, scriptText: original + "\n另一笔已保存的编辑。" });
    expect(() => store.updateEpisode({ projectId, episodeId, scriptText: "旧草稿", expectedScriptText: original })).toThrow("草稿没有写入");
    expect(store.openProject(projectId).episodes[0]!.scriptText).toContain("另一笔");
  });

  it("invalidates only changed picture joins and keeps marked failures as delivery blockers", async () => {
    const { store, projectId, episodeId, shots } = fixture();
    const [a, b] = shots;
    const ids = { prevShotId: a!.id, nextShotId: b!.id };
    expect(buildSeamVisualReviewUpdate(store.openProject(projectId), ids, "verified")).toBeNull();
    const ff = await probeFfmpegStatus(); expect(ff.ffmpegPath).toBeTruthy();
    for (const [index, shot] of shots.entries()) {
      const file = path.join(store.getWorkspaceRoot(), `${shot.id}.mp4`), duration = Math.max(shot.durationSec, shot.trimOutSec ?? 0) + 1;
      await runMediaBinary(ff.ffmpegPath!, ["-y", "-f", "lavfi", "-i", `color=c=${index ? "blue" : "red"}:s=64x64:r=10:d=${duration}`, "-c:v", "libx264", "-pix_fmt", "yuv420p", file]);
      const withCandidate = store.importShotTakeFromPath({ projectId, shotId: shot.id, kind: "video", sourceFilePath: file, durationSec: duration, preserveExistingSelection: true });
      const take = withCandidate.takes.find((item) => item.shotId === shot.id && item.kind === "video")!;
      store.selectTake({ projectId, shotId: shot.id, takeId: take.id, kind: "video" });
    }
    const build = (status: "verified" | "issue") => {
      const ws = store.openProject(projectId);
      const digest = auditEpisodeSeamsContinuity(ws, episodeId).seams[0]!.evidence!.digest;
      const patch = buildSeamVisualReviewUpdate(ws, ids, status, { digest, picture: true, action: true })!;
      store.updateShot({ ...patch, projectId });
    };
    const read = () => auditEpisodeSeamsContinuity(store.openProject(projectId), episodeId).seams[0]!;
    build("verified");
    expect(read().visualStatus).toBe("verified");
    store.updateProjectSettings({ projectId, bgmVolumeDb: -8 });
    expect(read().visualStatus).toBe("verified");
    for (const [patch, undo] of [
      [{ seamTransitionType: "dip_to_black" as const, seamTransitionSec: 0.8 }, { seamTransitionType: "cut" as const }],
      [{ freezeTailSec: 1.5 }, { freezeTailSec: 0 }],
      [{ playbackRate: 2 }, { playbackRate: 1 }],
      [{ reframe: { zoom: 1.2, panX: 0.1, panY: 0 } }, { reframe: null }],
    ] as const) {
      store.updateShot({ projectId, shotId: a!.id, ...patch });
      expect(read().visualStatus).toBe("pending_watch");
      store.updateShot({ projectId, shotId: a!.id, ...undo });
      expect(read().visualStatus).toBe("verified");
    }
    build("issue");
    store.updateShot({ projectId, shotId: a!.id, playbackRate: 2 });
    expect(read().visualStatus).toBe("issue");
    const qc = () => runEpisodeContentAndSubtitleQc({ workspace: store.openProject(projectId), episodeId, humanSignedOff: true });
    expect(qc().issues.find((i) => i.category === "seam_needs_repair")?.severity).toBe("error");
    expect(qc().humanSignedOff).toBe(false);
    build("verified");
    expect(qc().issues.some((i) => i.category === "seam_needs_repair")).toBe(false);
  });
});
