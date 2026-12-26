import { applyMotionOnlyDistillation } from "./plan-prompt-shared";
import { scopeHandActions } from "./scoped-video-action";
import { buildOfflinePerformanceSheet } from "../skills/performance-sheet";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { GEMINI_OMNI_VIDEO_MODEL } from "../../shared/types/provider";
import { autoInferShotBlocking, compileSpatialBlockingPromptLine } from "../../shared/spatial-auto-blocking";
import { distillMotionOnlyVideoPrompt } from "../../shared/prompt-distiller";
import { OAuthManager } from "../auth/auth-manager";
import { GlobalConfigStore } from "../storage/global-store";
import { ProjectStore } from "../storage/project-store";
import { GenerationJobQueue } from "./job-queue";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "flow-preview-"));
  const projects = new ProjectStore(join(root, "workspace"));
  const config = new GlobalConfigStore(join(root, "config"), {
    isAvailable: () => true,
    encryptToBase64: (v) => Buffer.from(v).toString("base64"),
    decryptFromBase64: (v) => Buffer.from(v, "base64").toString(),
  });
  const fetcher = vi.fn(async () => { throw new Error("unexpected external request"); });
  const queue = new GenerationJobQueue(projects, config, new OAuthManager(config, async () => undefined), fetcher);
  const ws = projects.createProject({ name: "夜航", aspectRatio: "9:16" });
  const shot = ws.shots[0]!;
  const ids = { projectId: ws.project.id, shotId: shot.id };
  // Omni's first_frame route also accepts a text-only shot when no still was chosen.
  projects.updateShot({ ...ids, durationSec: 4, visualPrompt: "只拍手，指尖按住船票，沿虚线撕开。", videoGenMode: "first_frame" });
  const prepare = () => queue.preparePlan({ ...ids, kind: "video", flowExportOnly: true });
  const close = () => { projects.closeAll(); config.close(); rmSync(root, { recursive: true, force: true }); };
  return { root, queue, config, projects, fetcher, ws, shot, ids, prepare, close };
}

it("previews Omni without a provider and never authorizes paid dispatch, even after changing flags", async () => {
  const f = fixture();
  try {
    const plan = f.prepare();
    expect(plan).toMatchObject({ flowExportOnly: true, canRun: false, blockingReason: null,
      providerSnapshotJson: "", modelId: GEMINI_OMNI_VIDEO_MODEL, qualityTier: "draft" });
    expect(plan.lockedInput?.finalPrompt).toContain("船票");
    expect(f.queue.detectPlanDrift(plan)).toEqual({ drifted: false, reasons: [] });
    expect(plan.lockedInput?.finalPrompt).not.toMatch(/纸页或信角|五官|闭口/);
    expect(plan.lockedInput?.finalPrompt).not.toMatch(/多参考资产一致性|参考视频运镜与节奏|锁定所有输入参考/);
    await expect(f.queue.confirmAndRun(plan)).rejects.toThrow(/Flow/);
    await expect(f.queue.confirmAndRun({ ...plan, canRun: true, flowExportOnly: false, providerSnapshotJson: "{}" })).rejects.toThrow(/Flow/);
    expect(f.config.getSnapshot().providers).toHaveLength(0);
    expect(f.projects.openProject(f.ids.projectId).jobs).toHaveLength(0);
    expect(f.fetcher).not.toHaveBeenCalled();
  } finally { f.close(); }
});

it("uses the same compiler and first-frame bytes as a configured Omni plan without changing the route", () => {
  const f = fixture();
  try {
    const file = join(f.root, "frame.png");
    writeFileSync(file, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/rrsAAAAASUVORK5CYII=", "base64"));
    f.projects.importShotTakeFromPath({ ...f.ids, kind: "image", sourceFilePath: file });
    f.projects.updateShot({ ...f.ids, videoGenMode: "first_frame" });
    const manual = f.prepare();
    expect(manual.blockingReason).toBeNull();
    expect(manual.visualInputs?.images).toHaveLength(1);
    expect(manual.lockedInput?.finalPrompt).not.toContain("五官");
    const provider = f.config.saveProvider({ name: "offline", protocol: "gemini-official",
      baseUrl: "https://generativelanguage.googleapis.com", apiKey: "fixture", models: [GEMINI_OMNI_VIDEO_MODEL], enabled: true });
    const catalog = f.config.getProviderCredentials(provider.id, "catalog")!;
    expect(f.config.saveProviderModelsIfUnchanged(catalog, provider.models)).toBe(true);
    f.config.updateRouting({ video: { source: "provider", sourceId: provider.id, modelId: GEMINI_OMNI_VIDEO_MODEL },
      image: null, script: null, tts: null });
    const api = f.queue.preparePlan({ ...f.ids, kind: "video", qualityTier: "draft" });
    expect(api.canRun, api.blockingReason ?? undefined).toBe(true);
    expect(api.lockedInput).toEqual(manual.lockedInput);
    expect(f.prepare().providerSnapshotJson).toBe("");
    expect(f.config.getSnapshot().routing.video?.sourceId).toBe(provider.id);
    expect(f.queue.detectPlanDrift(manual).drifted).toBe(false);
    f.projects.updateShot({ ...f.ids, visualPrompt: "只拍手，手指离开船票。" });
    expect(f.queue.detectPlanDrift(manual).drifted).toBe(true);
  } finally { f.close(); }
});

it("keeps missing-media blockers in a manual plan without advertising unprovided references", () => {
  const f = fixture();
  try {
    f.projects.updateShot({ ...f.ids, videoGenMode: "multimodal_ref" });
    const missing = f.prepare();
    expect(missing.blockingReason).toContain("多参考模式缺少可发送的图片或视频");
    expect(missing.canRun).toBe(false);
    expect(missing.lockedInput.finalPrompt).not.toMatch(/多参考资产一致性|参考视频运镜与节奏|锁定所有输入参考/);
    expect(f.fetcher).not.toHaveBeenCalled();
    f.projects.updateShot({ ...f.ids, videoGenMode: "first_last" });
    expect(f.prepare().blockingReason).toMatch(/首帧|尾帧/);
    expect(() => f.queue.preparePlan({ ...f.ids, kind: "speech", flowExportOnly: true })).toThrow();
  } finally { f.close(); }
});

it("retains camera and lighting but omits face directions when only hands are in view", () => {
  const f = fixture();
  try {
    const spatial = autoInferShotBlocking({ workspace: f.ws, shot: f.shot });
    spatial.actors.push({
      assetId: "pilot", label: "领航员", colorHex: "#123456", startPos: [0,0,0],
      endPos: [0,0,0], yawDeg: 90, actionPose: "idle", propKind: "none",
    });
    const hand = "手部特写，指尖按住车票。";
    const line = compileSpatialBlockingPromptLine(spatial, hand);
    expect(line).toContain("主光源");
    expect(line).toContain("运镜");
    expect(line).not.toMatch(/固定为|朝向镜头/);
    expect(compileSpatialBlockingPromptLine(spatial, "人物面部特写")).toContain("固定为");
    expect(distillMotionOnlyVideoPrompt({ visualPrompt: hand, hasLockedFirstFrame: true })).not.toContain("五官");
    expect(distillMotionOnlyVideoPrompt({ visualPrompt: "人物面部特写", hasLockedFirstFrame: true })).toContain("五官");
  } finally { f.close(); }
});

it("keeps post-only subtitles in the local review, with one copy of each timed hand action", () => {
  const f = fixture();
  try {
    const visualPrompt = "手部特写，手指轻触纸条。用结尾字幕衔接下一幕，翻到夹页时只露出一角旧纸，手指停一下，再抽出半张。纸贴在页上，手指应挡住纸边。保持四秒，末帧仍低头看书。不要在镜头里生成文字。";
    const shot = f.projects.updateShot({ ...f.ids, visualPrompt });
    const ws = f.projects.openProject(f.ids.projectId);
    const sheet = buildOfflinePerformanceSheet(ws, shot);
    const scoped = scopeHandActions(shot, sheet);
    expect(scoped?.postNotes).toEqual(["用结尾字幕衔接下一幕"]);
    const anchored = applyMotionOnlyDistillation(visualPrompt, shot, "video", true, false, true);
    expect(anchored).toContain("完整节拍，延续首帧");
    const textOnly = applyMotionOnlyDistillation(visualPrompt, shot, "video", false, false, true);
    expect(textOnly).not.toMatch(/字幕衔接|首帧/);
    const trial = applyMotionOnlyDistillation(visualPrompt, shot, "video", true, true, true);
    expect(trial).toContain("仅构图试验");
    expect(trial).not.toMatch(/字幕衔接|延续首帧/);
    expect(scoped?.sheet.beats.map(b => b.action).join("")).not.toMatch(/保持四秒|字幕/);
    expect(scoped?.sheet.keepConstraints).toContain("手指应挡住纸边");
    expect(scopeHandActions(shot, { ...sheet, sourceMode: "ai" })).toBeNull();
    expect(scopeHandActions(shot, { ...sheet, beats: sheet.beats.slice(1) })).toBeNull();
    expect(scopeHandActions({ ...shot, visualPrompt: "“" + visualPrompt + "”" }, sheet)).toBeNull();
    expect(sheet.beats.map(b => b.action).join("")).toBe(visualPrompt);
  } finally { f.close(); }
});

it("sends an AI hand repair description once and preserves all author-approved beats and constraints", () => {
  const f = fixture();
  try {
    const visualPrompt = "手部特写，指尖捏住纸角，沿书页缓缓抽出半张信纸。";
    const shot = f.projects.updateShot({ ...f.ids, visualPrompt });
    const ws = f.projects.openProject(f.ids.projectId);
    const sheet = {
      ...buildOfflinePerformanceSheet(ws, shot),
      sourceMode: "ai" as const, intent: visualPrompt,
      beats: [
        { order: 1, timeRange: "0-2s", action: "夹紧小角" },
        { order: 2, timeRange: "2-4s", action: "水平抽出半张" },
      ],
      keepConstraints: ["上页遮挡尚未抽出的部分"],
    };
    f.projects.updateShot({ ...f.ids, performanceSheet: sheet });
    const plan = f.prepare();
    expect(plan.blockingReason).toBeNull();
    const text = plan.lockedInput!.finalPrompt;
    expect(text.split(visualPrompt)).toHaveLength(2);
    expect(text).toContain("表演意图：" + visualPrompt);
    expect(text).toContain("2-4s｜水平抽出半张");
    expect(text).toContain(sheet.keepConstraints[0]!);
    expect(f.queue.detectPlanDrift(plan).drifted).toBe(false);
    f.projects.updateShot({ ...f.ids, performanceSheet: { ...sheet, intent: "保留书脊在画面右侧" } });
    expect(f.queue.detectPlanDrift(plan).drifted).toBe(true);
    const edited = f.prepare().lockedInput!.finalPrompt;
    expect(edited).toContain(visualPrompt);
    expect(edited).toContain("保留书脊在画面右侧");
  } finally { f.close(); }
});

it("reports local Flow as unverified and stops dispatch if script sync changes while queued", () => {
  const f = fixture();
  try {
    const plan = f.prepare();
    expect(plan.preprodChecks?.find(c => c.id === "provider_contract")?.status).toBe("not_evaluated");
    f.projects.withProjectDb(f.ids.projectId, db => db.run(
      "UPDATE episodes SET applied_script_digest = 'obsolete' WHERE id = ?", f.shot.episodeId,
    ));
    const stale = f.prepare();
    expect(stale.preprodChecks?.find(c => c.id === "script_sync")?.status).toBe("blocked");
    expect(stale.blockingReason).toContain("已改稿");
    expect(f.queue.detectPlanDrift(plan).drifted).toBe(true);
    expect(f.fetcher).not.toHaveBeenCalled();
  } finally { f.close(); }
});

it("rechecks the locked shot after a first-last bridge review, before any dispatch", () => {
  const f = fixture();
  try {
    const bytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/rrsAAAAASUVORK5CYII=", "base64");
    const file = join(f.root, "start.png");
    writeFileSync(file, bytes);
    f.projects.importShotTakeFromPath({ ...f.ids, kind: "image", sourceFilePath: file });
    writeFileSync(join(f.ws.dirPath, "assets/end.png"), bytes);
    f.projects.updateShot({ ...f.ids, videoGenMode: "first_last", endFrameMediaPath: "assets/end.png" });
    const plan = f.prepare();
    expect(plan.lockedInput.finalPrompt).toContain("[首尾帧物理桥接]");
    expect(plan.preprodChecks?.some(check => check.id === "first_last_feasibility")).toBe(true);
    expect(f.queue.detectPlanDrift(plan)).toEqual({ drifted: false, reasons: [] });
    f.projects.updateShot({ ...f.ids, locked: true });
    expect(f.queue.detectPlanDrift(plan).reasons).toContain("镜头已单镜锁定");
    expect(f.fetcher).not.toHaveBeenCalled();
  } finally { f.close(); }
});
