import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { compilePerformanceSheetPrompt, evaluatePerformanceSheetState } from "../../shared/performance-sheet";
import { ShotPerformanceSheetSchema } from "../../shared/types/performance-sheet";
import type { ActionPolishProposal } from "../../shared/types/story-pipeline";
import { ProjectStore } from "./project-store";
import {
  acceptShotFeedbackAiTurn, buildShotFeedbackContext, listShotFeedbackAiTurns,
  saveShotFeedbackAiTurn,
} from "./shot-feedback";

vi.mock("./project-write-lock", async (importOriginal) => {
  const locks = await importOriginal<typeof import("./project-write-lock")>();
  return {
    ...locks,
    acquireProjectWriteLock: (dir: string) => locks.acquireProjectWriteLock(dir, path.join(dir, ".lock-test")),
  };
});

let root: string;
let projects: ProjectStore;
afterEach(() => {
  projects.closeAll();
  rmSync(root, { recursive: true, force: true });
});

function setup(changes: Partial<ActionPolishProposal> = {}, options: { legacy?: boolean; noSheet?: boolean } = {}) {
  root = mkdtempSync(path.join(tmpdir(), "feedback-repair-"));
  projects = new ProjectStore(path.join(root, "work"));
  const initial = projects.createProject({ name: "返修隔离工程", aspectRatio: "9:16" });
  const projectId = initial.project.id, previous = initial.shots[0]!;
  const shotId = projects.createShot({ projectId, sceneId: previous.sceneId, episodeId: previous.episodeId }).id;
  const key = { projectId, shotId };
  const open = () => projects.openProject(projectId);
  const current = () => open().shots.find(s => s.id === shotId)!;
  projects.updateShot({
    ...key, durationSec: 4, trimInSec: 0, trimOutSec: 4, scale: "近景", cameraMove: "固定",
    visualPrompt: "手抬起，松开门把。", dialogue: "请进。", subtitle: "请进。",
    audioMode: "native_dialogue", nativeAudioEnabled: true,
    performanceSheet: options.noSheet ? null : ShotPerformanceSheetSchema.parse({
      intent: "原表演目标", beats: [{ order: 1, timeRange: "0-4s", action: "松开门把" }],
      keepConstraints: ["旧单约束"], dependencyDigest: "stale",
    }),
    continuityPlan: { continuityIn: { locationZoneLabel: "门口" } },
    seamState: { upstreamSeam: { sourceShotId: previous.id, sourceTakeId: null, status: "needs_review" } },
  });
  // Bytes exercise the actual import, confinement and rehash path. No decoder or remote service.
  for (const filename of ["chosen.mp4", "candidate.mp4"]) {
    const sourceFilePath = path.join(root, filename);
    writeFileSync(sourceFilePath, filename);
    projects.importShotTakeFromPath({ ...key, sourceFilePath, durationSec: 4, kind: "video",
      preserveExistingSelection: filename === "candidate.mp4" });
  }
  const before = current(), ws = open();
  const candidate = ws.takes.find(t => t.shotId === shotId && t.kind === "video" && t.id !== before.selectedVideoTakeId)!;
  const proposal: ActionPolishProposal = {
    skillTrace: { skillId: "action-polish", skillName: "返修", skillVersion: "1", sourceMode: "ai",
      providerSummary: "local fixture", inputRangeLabel: "", outputSummary: "", warnings: [], executedAt: "" },
    shotId, originalPrompt: before.visualPrompt, refinedVisualPrompt: "手先触到门把，再缓慢下压。",
    suggestedScale: before.scale, suggestedCameraMove: before.cameraMove, suggestedDurationSec: before.durationSec,
    actionBeats: ["0-1s｜手触到门把", "1–4秒｜手缓慢下压，末帧仍握住"],
    keepConstraints: ["指尖紧贴门把", "门仍关闭"], keyBeat: !before.keyBeat, keyBeatReason: "不影响当前标记",
    ...changes,
  };
  const turn = saveShotFeedbackAiTurn(projects, {
    ...key, feedbackId: null, parentId: null, question: "调整手部动作", proposal, rawResponse: "test",
    approvedContext: buildShotFeedbackContext(ws, shotId, options.legacy ? undefined : candidate.id),
    approvedConnection: "local", approvedRoute: { source: "provider", sourceId: "p", modelId: "m" },
    ledgerId: null, costStatus: "unknown",
  });
  const apply = (action?: Parameters<typeof acceptShotFeedbackAiTurn>[2]) =>
    acceptShotFeedbackAiTurn(projects, { ...key, turnId: turn.id }, action);
  const accepted = () => listShotFeedbackAiTurns(projects, projectId, shotId)[0]!.acceptedAt;
  return { apply, accepted, before, current, candidate, previous, ws, key, proposal };
}

it("只替换本镜文字和表演单，重新打开后能编译新动作，撤销保留原表演单过期状态和接缝", () => {
  const { apply, accepted, before, current, previous, ws, key, proposal } = setup();
  apply();
  projects.closeAll();
  const after = current(), reopened = projects.openProject(key.projectId);
  expect(accepted()).toBeTruthy();
  expect(after).toEqual({ ...before, visualPrompt: proposal.refinedVisualPrompt,
    performanceSheet: after.performanceSheet, updatedAt: after.updatedAt });
  expect(reopened.shots.find(s => s.id === previous.id)).toEqual(ws.shots.find(s => s.id === previous.id));
  expect(reopened.project.aspectRatio).toBe("9:16");
  expect(after.visualPrompt).toBe(proposal.refinedVisualPrompt);
  expect(after.performanceSheet).toMatchObject({
    sourceMode: "ai", keepConstraints: proposal.keepConstraints,
    beats: [{ order: 1, timeRange: "0-1s", action: "手触到门把" },
      { order: 2, timeRange: "1-4s", action: "手缓慢下压，末帧仍握住" }],
  });
  expect(evaluatePerformanceSheetState(reopened, after).status).toBe("ready");
  const compiled = compilePerformanceSheetPrompt(reopened, after, after.performanceSheet!);
  expect(compiled).toContain("手缓慢下压，末帧仍握住");
  expect(compiled).toContain("指尖紧贴门把");
  expect(compiled).not.toMatch(/松开门把|原表演目标|旧单约束/);
  expect(() => apply()).toThrow(/已采纳/);
  const undone = apply("undo");
  expect(accepted()).toBeNull();
  const restored = current();
  expect(restored).toEqual({ ...before, updatedAt: restored.updatedAt });
  expect(evaluatePerformanceSheetState(undone, current()).status).toBe("needs_review");
});

it("未指定分拍时间时等分实际时长，撤销恢复原本无单状态", () => {
  const { apply, current } = setup({ actionBeats: ["手触到门把", "手缓慢下压"] }, { noSheet: true });
  apply();
  expect(current().performanceSheet?.beats.map(b => b.timeRange)).toEqual(["0-2s", "2-4s"]);
  apply("undo");
  expect(current().performanceSheet).toBeNull();
});

it.each(["跨镜", "拒绝", "删除", "文件丢失", "内容变化", "版本变化", "表演单编辑", "改稿"])("阻止过期返修 %s", reason => {
  const { apply, accepted, current, candidate, ws, previous, key } = setup();
  if (reason === "内容变化") writeFileSync(path.join(ws.dirPath, candidate.mediaPath!), "changed");
  else if (reason === "文件丢失") rmSync(path.join(ws.dirPath, candidate.mediaPath!));
  else if (reason === "改稿") projects.updateShot({ ...key, visualPrompt: "作者新写的动作" });
  else if (reason === "表演单编辑") projects.updateShot({ ...key, performanceSheet: { ...current().performanceSheet!, intent: "刚编辑" } });
  else projects.withProjectDb(key.projectId, db => {
    if (reason === "删除") db.run("DELETE FROM takes WHERE id = ?", candidate.id);
    if (reason === "跨镜") db.run("UPDATE takes SET shot_id = ? WHERE id = ?", previous.id, candidate.id);
    if (reason === "拒绝") db.run("UPDATE takes SET rejected = 1 WHERE id = ?", candidate.id);
    if (reason === "版本变化") db.run("UPDATE takes SET version_number = 99 WHERE id = ?", candidate.id);
  });
  const existing = current();
  expect(() => apply()).toThrow(/变化|返修|校验/);
  expect(accepted()).toBeNull();
  expect(current()).toEqual(existing);
});

it.each([
  { suggestedDurationSec: 3 }, { suggestedCameraMove: "跟拍" }, { suggestedScale: "中景" },
  { actionBeats: ["0-1s｜动", "2-4s｜静"] }, { actionBeats: ["0-3s｜停"] },
  { actionBeats: [] }, { actionBeats: ["0-5s｜超时"] }, { actionBeats: ["0-2s｜触到", "1-4s｜下压"] },
  { actionBeats: ["0-2s｜触到", "下压"] }, { actionBeats: ["   "] }, { actionBeats: ["2-1s｜倒序"] },
] satisfies Partial<ActionPolishProposal>[])("拒绝改变镜头或缺少有效节拍 %j", changes => {
  const { apply, accepted, before, current } = setup(changes);
  expect(() => apply()).toThrow(/返修|节拍/);
  expect(current()).toEqual(before);
  expect(accepted()).toBeNull();
});

it("不能借返修采用候选，后续表演编辑也不能被撤销覆盖", () => {
  const { apply, accepted, current, candidate, key } = setup();
  expect(() => apply({ takeId: candidate.id, digest: "", verifiedDurationSec: 4, preserved: null })).toThrow(/返修/);
  apply();
  projects.updateShot({ ...key, performanceSheet: { ...current().performanceSheet!, intent: "后续编辑" } });
  expect(() => apply("undo")).toThrow(/已变化/);
  expect(accepted()).toBeTruthy();
  expect(current().performanceSheet?.intent).toBe("后续编辑");
});

it("写入时如连带改动声音则整笔返修回滚", () => {
  const { apply, accepted, before, current, key } = setup();
  projects.withProjectDb(key.projectId, db => db.run(
    "CREATE TEMP TRIGGER feedback_test AFTER UPDATE OF visual_prompt ON shots " +
    "BEGIN UPDATE shots SET native_audio_enabled = 0 WHERE id = new.id; END",
  ));
  expect(before.nativeAudioEnabled).toBe(true);
  expect(() => apply()).toThrow(/取消修改/);
  expect(current()).toEqual(before);
  expect(accepted()).toBeNull();
});

it("未指定返修版本的一般提案仍按原有路径调整景别", () => {
  const { apply, before, current } = setup({ suggestedScale: "中景" }, { legacy: true });
  apply();
  expect(current().scale).toBe("中景");
  expect(current().performanceSheet).toEqual(before.performanceSheet);
  apply("undo");
  expect(current().scale).toBe(before.scale);
});
