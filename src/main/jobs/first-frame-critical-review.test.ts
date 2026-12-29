import { exportExternalShotPack } from "../media/external-pack";
import { rememberWorkerCapabilities } from "../providers/worker-capabilities";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { ProjectStore } from "../storage/project-store";
import { GlobalConfigStore } from "../storage/global-store";
import { createSecretVault } from "../auth/secret-vault";
import { OAuthManager } from "../auth/auth-manager";
import { GenerationJobQueue } from "./job-queue";
import { confirmFirstFrameCriticalReview, firstFrameCriticalBlock, prepareFirstFrameCriticalReview } from "./first-frame-critical-review";

it("门、手、铃分别确认且绑定首帧内容，改写原文件后失效", () => {
  const root = mkdtempSync(path.join(tmpdir(), "first-frame-review-")), projects = new ProjectStore(root);
  try {
    const ws = projects.createProject({ name: "关键条件", aspectRatio: "16:9", initialScript: "关上门，手掌握住门把，铜铃挂在门扇上。" });
    const projectId = ws.project.id, shotId = ws.shots[0]!.id;
    projects.updateShot({ projectId, shotId, visualPrompt: "关上门，手掌握住门把，铜铃挂在门扇上。" });
    const file = path.join(ws.dirPath, "assets", "frame.png"); writeFileSync(file, "first frame A");
    projects.withProjectDb(projectId, (db) => {
      db.run("INSERT INTO takes (id, shot_id, kind, version_number, media_path, prompt_snapshot, provider_info, is_selected, created_at) VALUES (?, ?, 'image', 1, 'assets/frame.png', '', '', 1, ?)", "take1", shotId, new Date().toISOString());
      db.run("UPDATE shots SET selected_image_take_id = ? WHERE id = ?", "take1", shotId);
    });
    const current = () => projects.openProject(projectId);
    const pack = () => exportExternalShotPack({workspace: current(), projectDir: ws.dirPath, episodeId: ws.shots[0]!.episodeId, targetDir: root});
    expect(pack().message).toContain("待核");
    expect(firstFrameCriticalBlock(current(), current().shots[0]!)).toContain("待核");
    const preview = prepareFirstFrameCriticalReview(projects, projectId, shotId);
    expect(preview.conditions).toEqual(["door_closed", "hand_contact", "bell_attachment"]);
    expect(confirmFirstFrameCriticalReview(projects, projectId, shotId, ["door_closed"], preview.digest!).ok).toBe(false);
    expect(confirmFirstFrameCriticalReview(projects, projectId, shotId, preview.conditions, preview.digest!).ok).toBe(true);
    expect(firstFrameCriticalBlock(current(), current().shots[0]!)).toBeNull();
    expect(pack().ok).toBe(true);
    writeFileSync(file, "first frame B");
    expect(pack().message).toContain("待核");
    expect(firstFrameCriticalBlock(current(), current().shots[0]!)).toContain("待核");
    expect(confirmFirstFrameCriticalReview(projects, projectId, shotId, preview.conditions, preview.digest!).ok).toBe(false);
  } finally { projects.closeAll(); rmSync(root, { recursive: true, force: true }); }
});

it("关键条件未核验时不能规划付费视频，确认后内容变化仍不发包", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "first-frame-gate-")), projects = new ProjectStore(path.join(root, "projects"));
  const vault = createSecretVault({ isEncryptionAvailable: () => true, getSelectedStorageBackend: () => "dpapi", encryptString: (s) => Buffer.from(s), decryptString: (b) => b.toString() });
  const config = new GlobalConfigStore(path.join(root, "config"), vault);
  try {
    const provider = config.saveProvider({ name: "worker", protocol: "comfy-worker", baseUrl: "https://fixture.invalid", models: ["wan2.2-i2v-5b"], apiKey: "fixture", enabled: true });
    const catalog = config.getProviderCredentials(provider.id, "catalog");
    expect(catalog).toBeTruthy();
    expect(() => config.updateRouting({ video: { source: "provider", sourceId: provider.id, modelId: "wan2.2-i2v-5b" } })).toThrow(/目录/);
    rememberWorkerCapabilities(provider.baseUrl, catalog!.apiKey, {
      version: "aivora-worker-capabilities-v1", models: [{ id: "wan2.2-i2v-5b", video_inputs: ["image_base64"] }],
    });
    expect(config.saveProviderModelsIfUnchanged(catalog!, provider.models)).toBe(true);
    config.updateRouting({ script: null, image: null, video: { source: "provider", sourceId: provider.id, modelId: "wan2.2-i2v-5b" }, tts: null });
    const ws = projects.createProject({ name: "检查", aspectRatio: "16:9", initialScript: "关上门，手掌握住门把，铜铃挂在门扇上。" });
    const projectId = ws.project.id, shotId = ws.shots[0]!.id;
    projects.updateShot({ projectId, shotId, visualPrompt: "关上门，手掌握住门把，铜铃挂在门扇上。" });
    const source = path.join(root, "source.png");
    writeFileSync(source, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"));
    projects.importShotTakeFromPath({ projectId, shotId, kind: "image", sourceFilePath: source });
    let posts = 0;
    const queue = new GenerationJobQueue(projects, config, new OAuthManager(config, async () => undefined), async () => { posts++; return Response.json({}); }, 1, 2);
    const blocked = queue.preparePlan({ projectId, shotId, kind: "video" });
    expect(blocked.canRun).toBe(false); expect(blocked.blockingReason).toContain("待核");
    const preview = prepareFirstFrameCriticalReview(projects, projectId, shotId);
    expect(confirmFirstFrameCriticalReview(projects, projectId, shotId, preview.conditions, preview.digest!).ok).toBe(true);
    const plan = queue.preparePlan({ projectId, shotId, kind: "video" });
    expect(plan.canRun, plan.blockingReason ?? "").toBe(true);
    writeFileSync(path.join(ws.dirPath, preview.mediaPath!), "changed first-frame bytes");
    await expect(queue.confirmAndRun(plan)).rejects.toThrow();
    expect(posts).toBe(0);
  } finally {
    rememberWorkerCapabilities("https://fixture.invalid", "fixture", null);
    projects.closeAll(); config.close(); rmSync(root, { recursive: true, force: true });
  }
});
