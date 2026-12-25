import { createHash } from "node:crypto";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createSecretVault } from "../auth/secret-vault";
import { settleBudgetEntry } from "../jobs/budget-ledger";
import { prepareAuxiliaryAction } from "../jobs/auxiliary-approval";
import { defaultProviderRateLimiter } from "../jobs/provider-rate-limiter";
import { GlobalConfigStore } from "../storage/global-store";
import { ProjectStore } from "../storage/project-store";
import { saveVisualSpecVersion } from "../storage/visual-spec-store";
import { generateContactSheet } from "./contact-sheet";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";
import { inspectShotVisuals } from "./visual-review-service";

describe("visual review uses its selected source range and current context", () => {
  it("samples the blue crop, invalidates notes on dialogue changes and respects force refresh", async () => {
    const ff = await probeFfmpegStatus();
    if (!ff.available || !ff.ffmpegPath) throw new Error("FFmpeg required");
    const base = mkdtempSync(path.join(tmpdir(), "aivora-review-crop-"));
    const vault = createSecretVault({ isEncryptionAvailable: () => true, getSelectedStorageBackend: () => "dpapi", encryptString: (s) => Buffer.from(s), decryptString: (b) => b.toString() });
    const projects = new ProjectStore(path.join(base, "projects"));
    const config = new GlobalConfigStore(path.join(base, "config"), vault);
    try {
      const ws = projects.createProject({ name: "裁切审片", aspectRatio: "16:9" });
      const projectId = ws.project.id, shotId = ws.shots[0]!.id;
      const approve = (forceRefresh = false) => prepareAuxiliaryAction(projects, config, { kind: "visual", projectId, shotId, ...(forceRefresh ? { forceRefresh } : {}) }).approvalId;
      const provider = config.saveProvider({ name: "mock", protocol: "openai-chat", baseUrl: "https://provider.test/v1", models: ["gpt-4o"], apiKey: "mock", enabled: true });
      config.updateRouting({ script: { source: "provider", sourceId: provider.id, modelId: "gpt-4o" }, image: null, video: null, tts: null });
      const source = path.join(base, "colors.mp4");
      await runMediaBinary(ff.ffmpegPath, ["-nostdin", "-loglevel", "error", "-f", "lavfi", "-i", "color=red:s=320x180:d=3:r=30", "-f", "lavfi", "-i", "color=blue:s=320x180:d=3:r=30", "-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0[v]", "-map", "[v]", "-an", "-c:v", "libx264", "-pix_fmt", "yuv420p", source]);
      projects.importShotTakeFromPath({ projectId, shotId, kind: "video", sourceFilePath: source, durationSec: 6 });
      projects.withProjectDb(projectId, (db) => saveVisualSpecVersion(db, { projectId, scope: "project", scopeId: projectId, expectedRevision: 0, content: { palette: "项目冷蓝" }, reason: "" }));
      projects.withProjectDb(projectId, (db) => saveVisualSpecVersion(db, { projectId, scope: "scene", scopeId: ws.scenes[0]!.id, expectedRevision: 0, content: { lighting: "场内暖金" }, reason: "" }));
      const preview = prepareAuxiliaryAction(projects, config, { kind: "visual", projectId, shotId });
      expect(preview.content).toContain("素材生成时的视觉规范版本未知");
      expect(preview.content).toContain("项目冷蓝");
      expect(preview.content).toContain("场内暖金");
      projects.withProjectDb(projectId, (db) => saveVisualSpecVersion(db, { projectId, scope: "project", scopeId: projectId, expectedRevision: 1, content: { palette: "项目冷蓝", composition: "新增构图要求" }, reason: "用户修改" }));
      let oldApprovalPosts = 0;
      const rejectedApproval = await inspectShotVisuals({ projects, globalConfig: config, approvalId: preview.approvalId, projectId, shotId, fetcher: async () => { oldApprovalPosts++; return Response.json({}); } });
      expect(rejectedApproval.ok).toBe(false);
      expect(oldApprovalPosts).toBe(0);
      const holds = await Promise.all(Array.from({ length: 4 }, () => defaultProviderRateLimiter.acquire(`openai-chat:${provider.id}`, 4)));
      try {
        let queuedPosts = 0;
        const pending = inspectShotVisuals({ projects, globalConfig: config, approvalId: approve(true), projectId, shotId, forceRefresh: true, fetcher: async () => { queuedPosts++; return Response.json({}); } });
        let reserved = false;
        for (let i = 0; i < 150; i++) {
          reserved = projects.withProjectDb(projectId, (db) => Boolean(db.get("SELECT id FROM budget_ledger WHERE status = 'reserved' LIMIT 1")));
          if (reserved) break;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        expect(reserved).toBe(true);
        projects.updateShot({ projectId, shotId, visualPrompt: "排队期间修改" });
        holds.forEach((release) => release());
        const rejected = await pending;
        expect(rejected.ok).toBe(false);
        expect(rejected.message).toContain("未发送");
        expect(queuedPosts).toBe(0);
        projects.updateShot({ projectId, shotId, visualPrompt: ws.shots[0]!.visualPrompt });
      } finally { holds.forEach((release) => release()); }
      let calls = 0;
      const prompts: string[] = [];
      const fetcher: typeof fetch = async (_url, init) => { calls++; const body = JSON.parse(String(init?.body)); prompts.push(body.messages[0].content[0].text); return Response.json({ choices: [{ message: { content: JSON.stringify({ score: 81, issues: [], summary: `mock ${calls}` }) } }] }); };
      const review = async (trimInSec: number, trimOutSec: number, dialogue: string, forceRefresh = false) => {
        projects.updateShot({ projectId, shotId, durationSec: 6, trimInSec, trimOutSec, dialogue });
        const result = await inspectShotVisuals({ projects, globalConfig: config, approvalId: approve(forceRefresh), projectId, shotId, forceRefresh, fetcher });
        // This is a simulated provider; reconcile only its synthetic charges between trials.
        projects.withProjectDb(projectId, (db) => {
          for (const row of db.all<{ id: string }>("SELECT id FROM budget_ledger WHERE status = 'unknown_hold'")) settleBudgetEntry(db, row.id, "succeeded", { actualCents: 0 });
        });
        expect(result.ok, result.message).toBe(true);
        return result;
      };
      await review(0, 3, "第一句");
      const blue = await review(3, 6, "第一句");
      expect(blue.visualQcReport?.summary).toContain("未逐帧检查");
      expect(blue.visualQcReport?.summary).toContain("素材生成时的视觉规范版本未知");
      expect(blue.sampleTimesSec).toHaveLength(9);
      expect(blue.sampleTimesSec!.every((time) => time >= 3 && time <= 6)).toBe(true);
      const control = await generateContactSheet({ mediaAbsPath: source, mediaSha256: createHash("sha256").update(readFileSync(source)).digest("hex"), cacheDir: path.join(base, "control"), startSec: 3, endSec: 6 });
      expect(readFileSync(blue.contactSheetPath!)).toEqual(readFileSync(control.imagePath));
      const raw = path.join(base, "sheet.rgb");
      await runMediaBinary(ff.ffmpegPath, ["-hide_banner", "-nostdin", "-y", "-i", blue.contactSheetPath!, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", raw]);
      const pixels = readFileSync(raw);
      const width = 976; // 3 x 320 tiles plus four 4-pixel margins/paddings
      for (let row = 0; row < 3; row++) for (let col = 0; col < 3; col++) {
        const offset = ((4 + row * 184 + 90) * width + 4 + col * 324 + 160) * 3;
        expect(pixels[offset]).toBeLessThan(40);
        expect(pixels[offset + 2]).toBeGreaterThan(180);
      }
      expect(calls).toBe(2);
      expect(prompts[0]).toContain("项目冷蓝");
      expect(prompts[0]).toContain("场内暖金");
      expect(prompts[0]).toContain("素材生成时的视觉规范版本未知");
      expect((await review(3, 6, "另一句")).cached).toBe(false);
      expect((await review(3, 6, "另一句", true)).cached).toBe(false);
      expect(calls).toBe(4);
      projects.withProjectDb(projectId, (db) => saveVisualSpecVersion(db, { projectId, scope: "scene", scopeId: ws.scenes[0]!.id, expectedRevision: 1, content: { lighting: "新场内光线" }, reason: "" }));
      expect((await review(3, 6, "另一句")).cached).toBe(false);
      expect(prompts.at(-1)).toContain("新场内光线");
      projects.updateShot({ projectId, shotId, dialogue: "等待审片" });
      const stale = await inspectShotVisuals({ projects, globalConfig: config, approvalId: approve(), projectId, shotId, fetcher: async () => {
        projects.updateShot({ projectId, shotId, dialogue: "审片期间修改" });
        return Response.json({ choices: [{ message: { content: JSON.stringify({ score: 99, issues: [], summary: "旧结果" }) } }] });
      } });
      expect(stale.ok).toBe(false);
      expect(stale.message).toContain("变化");
      projects.withProjectDb(projectId, (db) => {
        for (const row of db.all<{ id: string }>("SELECT id FROM budget_ledger WHERE status = 'unknown_hold'")) settleBudgetEntry(db, row.id, "succeeded", { actualCents: 0 });
      });
      const staleSpec = await inspectShotVisuals({ projects, globalConfig: config, approvalId: approve(true), projectId, shotId, forceRefresh: true, fetcher: async () => {
        projects.withProjectDb(projectId, (db) => saveVisualSpecVersion(db, { projectId, scope: "scene", scopeId: ws.scenes[0]!.id, expectedRevision: 2, content: { lighting: "审片期间变化" }, reason: "" }));
        return Response.json({ choices: [{ message: { content: JSON.stringify({ score: 99, issues: [], summary: "旧规范结果" }) } }] });
      } });
      expect(staleSpec.ok).toBe(false);
      expect(staleSpec.message).toContain("变化");
      projects.withProjectDb(projectId, (db) => {
        for (const row of db.all<{ id: string }>("SELECT id FROM budget_ledger WHERE status = 'unknown_hold'")) settleBudgetEntry(db, row.id, "succeeded", { actualCents: 0 });
      });
      const refFile = path.join(base, "reference.png");
      await runMediaBinary(ff.ffmpegPath, ["-hide_banner", "-nostdin", "-y", "-i", source, "-frames:v", "1", refFile]);
      const asset = projects.createAsset({ projectId, kind: "character", name: "样张" });
      const imported = projects.importAssetImageFromPath({ projectId, assetId: asset.id, sourceFilePath: refFile });
      projects.withProjectDb(projectId, (db) => saveVisualSpecVersion(db, { projectId, scope: "project", scopeId: projectId, expectedRevision: 2, content: { palette: "项目冷蓝", referenceAssetIds: [asset.id] }, reason: "" }));
      const withRef = await review(3, 6, "审片期间修改", true);
      expect(withRef.visualQcReport?.summary).toContain("参考样张未随本次审片发送");
      projects.withProjectDb(projectId, (db) => {
        for (const row of db.all<{ id: string }>("SELECT id FROM budget_ledger WHERE status = 'unknown_hold'")) settleBudgetEntry(db, row.id, "succeeded", { actualCents: 0 });
      });
      const changedRef = await inspectShotVisuals({ projects, globalConfig: config, approvalId: approve(true), projectId, shotId, forceRefresh: true, fetcher: async () => {
        appendFileSync(path.join(ws.dirPath, imported.mediaPath!), "changed");
        return Response.json({ choices: [{ message: { content: JSON.stringify({ score: 99, issues: [], summary: "旧样张结果" }) } }] });
      } });
      expect(changedRef.ok).toBe(false);
      expect(changedRef.message).toContain("变化");
    } finally { projects.closeAll(); config.close(); rmSync(base, { recursive: true, force: true }); }
  }, 60_000);
});
