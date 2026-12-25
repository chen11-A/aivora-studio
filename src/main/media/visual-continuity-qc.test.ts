import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createSecretVault } from "../auth/secret-vault";
import { recordSuccessfulTakeInDb } from "../jobs/job-persistence";
import { prepareAuxiliaryAction } from "../jobs/auxiliary-approval";
import { authorizeAndReserveBudget, setProjectBudgetCap } from "../jobs/budget-ledger";
import { runLipSyncRequest } from "../providers/dialogue-media-adapters";
import { writeActiveSkills } from "../skills/active-skills";
import { runPerformanceSheetProposal } from "../skills/performance-sheet";
import { SkillMdRegistry } from "../skills/skill-md-registry";
import { GlobalConfigStore } from "../storage/global-store";
import { ProjectStore } from "../storage/project-store";
import { AUDIO_ENC, BASE_FFMPEG, VIDEO_ENC } from "./ffmpeg-presets";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";
import { inspectShotVisuals } from "./visual-review-service";

const tempDirs: string[] = [];

const mockVault = createSecretVault({
  isEncryptionAvailable: () => true,
  getSelectedStorageBackend: () => "dpapi",
  encryptString: (plain) => Buffer.from(plain, "utf8"),
  decryptString: (buf) => buf.toString("utf8"),
});

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("M4 0-cost dHash + RGB visual continuity pre-screen, SKILL.md performance sheet injection, and Comfy Lip-Sync", () => {
  it("detects I2V opening-frame dHash jump & color cast at 0 cost and persists visualQcReport in shots.seam_state_json", async () => {
    const ff = await probeFfmpegStatus();
    expect(ff.available && ff.ffmpegPath).toBeTruthy();
    const ffmpegPath = ff.ffmpegPath!;

    const root = mkdtempSync(path.join(tmpdir(), "aivora-m4-vqc-"));
    tempDirs.push(root);
    const projects = new ProjectStore(path.join(root, "projects"));
    const globalConfig = new GlobalConfigStore(path.join(root, "global"), mockVault);

    try {
      const ws0 = projects.createProject({ name: "视觉连戏初筛", aspectRatio: "16:9", stylePreset: "电影写实" });
      const projectId = ws0.project.id;
      const projDir = projects.resolveProjectDir(projectId)!;
      mkdirSync(path.join(projDir, "assets"), { recursive: true });

      // Generate an anchor PNG with a bright white left half & dark navy right half
      const anchorPng = path.join(root, "anchor.png");
      await runMediaBinary(ffmpegPath, [
        ...BASE_FFMPEG,
        "-f",
        "lavfi",
        "-i",
        "color=c=navy:s=320x180:d=0.1,drawbox=x=0:y=0:w=160:h=180:color=white:t=fill",
        "-frames:v",
        "1",
        anchorPng,
      ]);

      // Matching video (same white-left / navy-right layout)
      const matchingMp4 = path.join(projDir, "assets", "match_vid.mp4");
      await runMediaBinary(ffmpegPath, [
        ...BASE_FFMPEG,
        "-f",
        "lavfi",
        "-i",
        "color=c=navy:s=320x180:r=30:d=1.2,drawbox=x=0:y=0:w=160:h=180:color=white:t=fill",
        "-f",
        "lavfi",
        "-i",
        "anullsrc=r=48000:cl=stereo:d=1.2",
        ...VIDEO_ENC,
        ...AUDIO_ENC,
        matchingMp4,
      ]);

      // Drifted video (inverted right-half crimson red -> strong dHash jump AND strong RGB shift!)
      const jumpedMp4 = path.join(projDir, "assets", "jumped_vid.mp4");
      await runMediaBinary(ffmpegPath, [
        ...BASE_FFMPEG,
        "-f",
        "lavfi",
        "-i",
        "color=c=yellow:s=320x180:r=30:d=1.2,drawbox=x=160:y=0:w=160:h=180:color=crimson:t=fill",
        "-f",
        "lavfi",
        "-i",
        "anullsrc=r=48000:cl=stereo:d=1.2",
        ...VIDEO_ENC,
        ...AUDIO_ENC,
        jumpedMp4,
      ]);

      const shot = ws0.shots[0]!;
      projects.updateShot({ projectId, shotId: shot.id, durationSec: 1.2, trimInSec: 0, trimOutSec: 1.2 });
      projects.importShotTakeFromPath({
        projectId,
        shotId: shot.id,
        kind: "image",
        sourceFilePath: anchorPng,
      });

      const okTake = recordSuccessfulTakeInDb(projects, {
        projectId,
        shotId: shot.id,
        kind: "video",
        media: { mediaPath: "assets/match_vid.mp4", mediaSha256: "sha_match" },
        promptSnapshot: "p",
        providerInfo: "Seedance",
        durationSec: 1.2,
      });
      projects.selectTake({ projectId, shotId: shot.id, takeId: okTake.takeId, kind: "video" });

      const cleanQc = await inspectShotVisuals({ projects, globalConfig, projectId, shotId: shot.id });
      expect(cleanQc.ok).toBe(true);
      expect(cleanQc.localOnly).toBe(true);
      expect(cleanQc.issues).toEqual([]);
      expect(cleanQc.visualQcReport?.flaggedDrift).toBe(false);
      expect(cleanQc.visualQcReport?.summary).toContain("未检查完整动作");

      // Now switch to the jumped/color-shifted video take and run 0-cost QC again
      const badTake = recordSuccessfulTakeInDb(projects, {
        projectId,
        shotId: shot.id,
        kind: "video",
        media: { mediaPath: "assets/jumped_vid.mp4", mediaSha256: "sha_jump" },
        promptSnapshot: "p",
        providerInfo: "Seedance",
        durationSec: 1.2,
      });
      projects.selectTake({ projectId, shotId: shot.id, takeId: badTake.takeId, kind: "video" });

      const driftQc = await inspectShotVisuals({
        projects,
        globalConfig,
        projectId,
        shotId: shot.id,
        forceRefresh: true,
      });
      expect(driftQc.ok).toBe(true);
      expect(driftQc.issues!.length).toBeGreaterThan(0);
      expect(driftQc.visualQcReport?.flaggedDrift).toBe(true);

      const persisted = projects.openProject(projectId).shots.find((s) => s.id === shot.id)!;
      expect(persisted.seamState?.visualQcReport?.flaggedDrift).toBe(true);

      const provider = globalConfig.saveProvider({ name: "mock", protocol: "openai-chat", baseUrl: "https://example.test/v1", models: ["vision-test"], apiKey: "key", enabled: true });
      globalConfig.updateRouting({ script: { source: "provider", sourceId: provider.id, modelId: "vision-test" }, image: null, video: null, tts: null });
      projects.withProjectDb(projectId, (db) => {
        setProjectBudgetCap(db, projectId, 1);
        authorizeAndReserveBudget(db, { projectId, kind: "text", quotedCents: 1, inputSha256: "hold", providerLabel: "mock", modelId: "vision-test" });
      });
      let requests = 0;
      const { approvalId } = prepareAuxiliaryAction(projects, globalConfig, { kind: "visual", projectId, shotId: shot.id, forceRefresh: true });
      const blocked = await inspectShotVisuals({ projects, globalConfig, approvalId, projectId, shotId: shot.id, forceRefresh: true, fetcher: async () => { requests++; return Response.json({}); } });
      expect(blocked.ok).toBe(false);
      expect(blocked.message).toContain("预算上限");
      expect(requests).toBe(0);
    } finally {
      projects.closeAll();
      globalConfig.close();
    }
  }, 30_000);

  it("injects active storyboard SKILL.md into runPerformanceSheetProposal and routes comfy-worker LatentSync 1.6 payload", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "aivora-m4-skill-lip-"));
    tempDirs.push(root);
    const projects = new ProjectStore(path.join(root, "projects"));
    try {
      const ws0 = projects.createProject({ name: "流派技能与对口型", aspectRatio: "16:9", stylePreset: "古风悬疑" });
      const reg = new SkillMdRegistry(path.join(ws0.dirPath, ".aivora", "skills"));
      const saved = reg.saveSkill(
        "suspense-thriller",
        "---\nname: 悬疑高张力微表演\nversion: 1.0.0\nstage: storyboard\n---\n每 2 秒制造眼神停顿与手部物证细节反差。\n",
      );
      writeActiveSkills(ws0.dirPath, {
        screenplaySkillId: "screenplay-default",
        storyboardSkillId: saved.id,
      });

      let capturedSystemPrompt = "";
      await runPerformanceSheetProposal({
        workspace: projects.openProject(ws0.project.id),
        shotId: ws0.shots[0]!.id,
        hasScriptRouting: true,
        runTextModel: async (req) => {
          capturedSystemPrompt = req.systemPrompt;
          return { ok: false, message: "offline fallback check" };
        },
      });
      expect(capturedSystemPrompt).toContain('id="suspense-thriller"');
      expect(capturedSystemPrompt).toContain("眼神停顿与手部物证细节反差");

      // Verify ComfyUI worker LatentSync 1.6 endpoint & payload
      let postedUrl = "";
      let postedBody: Record<string, unknown> = {};
      const res = await runLipSyncRequest(
        {
          baseUrl: "https://colab-tunnel.trycloudflare.com",
          apiKey: "tok_comfy",
          modelId: "latentsync-1.6",
          protocol: "comfy-worker",
          videoBase64: "AAAA",
          audioBase64: "BBBB",
          audioMime: "audio/wav",
        },
        async (url, init) => {
          postedUrl = String(url);
          postedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          return new Response(
            JSON.stringify({ task_id: "comfy_ls_1", video_base64: Buffer.from("fake-mp4-bytes").toString("base64") }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        },
      );
      expect(postedUrl).toBe("https://colab-tunnel.trycloudflare.com/aivora/lipsync");
      expect(postedBody.workflow).toBe("latentsync-1.6");
      expect(res.remoteTaskId).toBe("comfy_ls_1");
      expect(res.videoBytes.toString("utf8")).toBe("fake-mp4-bytes");
    } finally {
      projects.closeAll();
    }
  });
});
