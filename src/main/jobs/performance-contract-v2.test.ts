import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildAudioMouthContract,
  buildShotEndFramePrompt,
  resolveShotAntiDriftRules,
  visualFocusConflict,
} from "../../shared/prompt-compiler";
import { distillMotionOnlyVideoPrompt } from "../../shared/prompt-distiller";
import { ShotSpatialBlockingSchema } from "../../shared/types/spatial-stage";
import { saveDialogueAdaptationApproval } from "../skills/director-dialogue-gate";
import { GlobalConfigStore } from "../storage/global-store";
import { ProjectStore } from "../storage/project-store";
import {
  applyPerformanceContractV2ToPlan,
  createPerformanceContractV2Extension,
  resolveSpeakerBboxForShot,
} from "./performance-contract-v2";
import { buildGenerationPlan } from "./plan-builder";
import { detectGenerationPlanDrift } from "./plan-drift";

describe("Performance Contract v2 PlanExtension & Speaker BBox", () => {
  it("keeps hand-only, unknown-subject, object-only and facial-closeup focus rules distinct", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "aivora-focus-"));
    const store = new ProjectStore(dir);
    try {
      const ws = store.createProject({ name: "对焦", aspectRatio: "9:16" });
      const prompt = "指尖压着书页，揭开当前页露出信角，指尖先碰纸再抽出一部分；画面不出现脸。";
      for (const scale of ["中景", "近景", "特写"] as const) {
        const shot = { ...ws.shots[0]!, scale, visualPrompt: prompt };
        const locks = resolveShotAntiDriftRules(ws, shot).positiveLocks.join(" ");
        const distilled = distillMotionOnlyVideoPrompt({ visualPrompt: prompt, hasLockedFirstFrame: true });
        expect(distilled).toContain("指尖");
        expect(locks + buildShotEndFramePrompt(ws, shot)).not.toMatch(/五官|眼睛|脸部骨相/);
        expect(buildAudioMouthContract(ws, shot, true)).toContain("自然环境底噪");
        expect(buildAudioMouthContract(ws, shot, true)).not.toContain("闭口");
        if (scale !== "中景") expect(locks).toContain("指尖");
      }
      const unknown = { ...ws.shots[0]!, scale: "特写" as const, visualPrompt: "缓慢移动，光线不变。" };
      expect(resolveShotAntiDriftRules(ws, unknown).positiveLocks.join(" ")).toContain("主体未明确");
      expect(resolveShotAntiDriftRules(ws, unknown).positiveLocks.join(" ")).not.toMatch(/眼睛|指尖/);
      const face = { ...unknown, visualPrompt: "人物面部特写，对焦眼睛，眼神望向窗外。" };
      expect(resolveShotAntiDriftRules(ws, face).positiveLocks.join(" ")).toContain("眼睛");
      expect(visualFocusConflict("无人入画，对焦人物的眼睛。")).toContain("无人入画");
      expect(visualFocusConflict("没有人物，不对焦眼睛，焦点停在杯沿。")).toBeNull();
    } finally {
      store.closeAll();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces dialogue adaptation approval, populates speechTurns, and computes speakerBbox isolation anchors", () => {
    const root = mkdtempSync(path.join(tmpdir(), "aivora-perf-v2-"));
    const store = new ProjectStore(path.join(root, "ws"));
    const cfg = new GlobalConfigStore(path.join(root, "cfg"), {
      isAvailable: () => true,
      encryptToBase64: (s) => s,
      decryptFromBase64: (s) => s,
    });
    const ext = createPerformanceContractV2Extension();
    try {
      const ttsProv = cfg.saveProvider({
        name: "TTS",
        protocol: "openai-tts",
        baseUrl: "https://api.openai.com/v1",
        models: ["tts-1"],
        apiKey: "sk-test",
        enabled: true,
      });
      const vidProv = cfg.saveProvider({
        name: "Vid",
        protocol: "gemini-official",
        baseUrl: "https://generativelanguage.googleapis.com",
        models: ["gemini-omni-1.2-flash"],
        apiKey: "gk-test",
        enabled: true,
      });
      for (const saved of [ttsProv, vidProv]) {
        const catalog = cfg.getProviderCredentials(saved.id, "catalog");
        expect(catalog).toBeTruthy();
        expect(cfg.saveProviderModelsIfUnchanged(catalog!, saved.models)).toBe(true);
      }
      cfg.updateRouting({
        script: null,
        image: null,
        video: { source: "provider", sourceId: vidProv.id, modelId: "gemini-omni-1.2-flash" },
        tts: { source: "provider", sourceId: ttsProv.id, modelId: "tts-1" },
      });

      const ws = store.createProject({
        name: "对白与锚框",
        aspectRatio: "16:9",
        initialScript: "林晚：我看见他走进去了。",
      });
      const projectId = ws.project.id;
      const episodeId = ws.episodes[0]!.id;
      const shotId = ws.shots[0]!.id;
      const actorA = store.createAsset({ projectId, kind: "character", name: "林晚", voiceId: "nova" });
      const actorB = store.createAsset({ projectId, kind: "character", name: "沈砚", voiceId: "onyx" });

      // 1. Adapted dialogue without approval in dialogue_adaptation_approvals must be blocked
      store.updateShot({
        projectId,
        shotId,
        dialogue: "他根本没进去。",
        speaker: "林晚",
        speakerAssetId: actorA.id,
        speakerStatus: "confirmed",
        sourceSpan: { paragraphStart: 0, paragraphEnd: 0 },
        characterAssetIds: [actorA.id, actorB.id],
      });
      const blockedPlan = buildGenerationPlan({
        projects: store,
        globalConfig: cfg,
        activeInputHashes: new Set(),
        extensions: [ext],
        input: { projectId, shotId, kind: "speech" },
      });
      expect(blockedPlan.canRun).toBe(false);
      expect(blockedPlan.blockingReason).toContain("改编");

      // Record explicit approval in dialogue_adaptation_approvals -> now allowed
      const curWs = store.openProject(projectId);
      const curShot = curWs.shots.find((s) => s.id === shotId)!;
      store.withProjectDb(projectId, (db) =>
        saveDialogueAdaptationApproval(db, curWs, curShot, "prop_1", new Date().toISOString()),
      );
      const approvedPlan = buildGenerationPlan({
        projects: store,
        globalConfig: cfg,
        activeInputHashes: new Set(),
        extensions: [ext],
        input: { projectId, shotId, kind: "speech" },
      });
      expect(approvedPlan.canRun, approvedPlan.blockingReason ?? "").toBe(true);

      // 2. Multi-turn speech populates lockedInput.speechTurns and detects turn drift
      store.updateEpisode({
        projectId,
        episodeId,
        scriptText: "林晚问：“灯亮吗？”沈砚答：“灭了。”",
      });
      store.updateShot({
        projectId,
        shotId,
        dialogue: "灯亮吗？灭了。",
        speaker: "林晚",
        speakerAssetId: actorA.id,
        speakerStatus: "confirmed",
        dialogueTurns: [
          { id: "t1", speaker: "林晚", speakerAssetId: actorA.id, text: "灯亮吗？" },
          { id: "t2", speaker: "沈砚", speakerAssetId: actorB.id, text: "灭了。", isOffScreen: true },
        ],
        spatialBlocking: ShotSpatialBlockingSchema.parse({
          cameraStart: { position: [0, 1.5, 5], target: [0, 1.5, 0], fovDeg: 45 },
          cameraEnd: { position: [0, 1.5, 5], target: [0, 1.5, 0], fovDeg: 45 },
          actors: [
            {
              assetId: actorA.id,
              label: "林晚",
              startPos: [-0.8, 0, 0],
              endPos: [-0.8, 0, 0],
              yawDeg: 90,
            },
            {
              assetId: actorB.id,
              label: "沈砚",
              startPos: [1.0, 0, 0],
              endPos: [1.0, 0, 0],
              yawDeg: -90,
            },
          ],
        }),
      });
      const multiRaw = buildGenerationPlan({
        projects: store,
        globalConfig: cfg,
        activeInputHashes: new Set(),
        extensions: [ext],
        input: { projectId, shotId, kind: "speech" },
      });
      const multiPlan = applyPerformanceContractV2ToPlan(store, store.openProject(projectId), multiRaw);
      expect(multiPlan.canRun, multiPlan.blockingReason ?? "").toBe(true);
      expect(multiPlan.lockedInput.speechTurns).toEqual([
        { turnId: "t1", speaker: "林晚", text: "灯亮吗？", voiceId: "nova", isOffScreen: false },
        { turnId: "t2", speaker: "沈砚", text: "灭了。", voiceId: "onyx", isOffScreen: true },
      ]);
      expect(multiPlan.lockedInput.speakerBbox).toBeTruthy();
      const [bx, by, bw, bh] = multiPlan.lockedInput.speakerBbox!;
      expect(bx).toBeGreaterThanOrEqual(0);
      expect(bx).toBeLessThan(0.5); // actorA is at x=-0.8 (left half of frame)
      expect(by).toBeGreaterThanOrEqual(0);
      expect(bw).toBeGreaterThan(0);
      expect(bh).toBeGreaterThan(0);

      // Video plan also gets speakerBbox when on-screen speaker has spatial blocking
      const videoRaw = buildGenerationPlan({
        projects: store,
        globalConfig: cfg,
        activeInputHashes: new Set(),
        extensions: [ext],
        input: { projectId, shotId, kind: "video", qualityTier: "draft" },
      });
      const videoPlan = applyPerformanceContractV2ToPlan(store, store.openProject(projectId), videoRaw);
      expect(videoPlan.lockedInput.speakerBbox).toEqual(multiPlan.lockedInput.speakerBbox);

      // Off-screen speaker gets null speakerBbox
      const offscreenWs = store.openProject(projectId);
      const offscreenShot = {
        ...offscreenWs.shots.find((s) => s.id === shotId)!,
        characterAssetIds: [actorB.id],
      };
      expect(resolveSpeakerBboxForShot(offscreenWs, offscreenShot)).toBeNull();

      // Mutating a character voice triggers drift via extension
      store.updateAsset({ projectId, assetId: actorB.id, voiceId: "echo" });
      const drift = detectGenerationPlanDrift(store.openProject(projectId), multiPlan, {
        extensions: [ext],
      });
      expect(drift.drifted).toBe(true);
      expect(drift.reasons).toContain("逐句角色、台词或声线");
    } finally {
      cfg.close();
      store.closeAll();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
