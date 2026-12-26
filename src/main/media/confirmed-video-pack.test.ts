import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { SpatialActorTrackSchema } from "../../shared/types/spatial-stage";
import { autoInferShotBlocking } from "../../shared/spatial-auto-blocking";
import { OAuthManager } from "../auth/auth-manager";
import { GenerationJobQueue } from "../jobs/job-queue";
import { dispatchGenerationJob } from "../jobs/job-dispatcher";
import { GlobalConfigStore } from "../storage/global-store";
import { ProjectStore } from "../storage/project-store";
import { ConfirmedVideoPacks } from "./confirmed-video-pack";

it.each([[false, false], [true, false], [true, true]])("official input image=%s spatial=%s", async (image, spatial) => {
  const root = mkdtempSync(path.join(tmpdir(), "native-pack-"));
  const projects = new ProjectStore(path.join(root, "ws"));
  const config = new GlobalConfigStore(path.join(root, "cfg"), {
    isAvailable: () => true, encryptToBase64: s => Buffer.from(s).toString("base64"),
    decryptFromBase64: s => Buffer.from(s, "base64").toString(),
  });
  try {
    const ws = projects.createProject({ name: "离线", aspectRatio: "9:16" });
    const shot = ws.shots[0]!;
    const ids = { projectId: ws.project.id, shotId: shot.id };
    const modelId = "gemini-omni-1.1-flash";
    const provider = config.saveProvider({ name: "offline", protocol: "gemini-official",
      baseUrl: "https://example.invalid", apiKey: "dummy", models: [modelId], enabled: true });
    config.updateRouting({ video: { source: "provider", sourceId: provider.id, modelId },
      image: null, script: null, tts: null });
    let calls = 0;
    const queue = new GenerationJobQueue(projects, config, new OAuthManager(config, async () => undefined),
      async () => { calls++; throw Error("offline"); });
    projects.updateShot({ ...ids, visualPrompt: "风吹动书页。", durationSec: 4, videoPlanMode: "paid_video",
      videoGenMode: "first_frame", selectedImageTakeId: null });
    if (image) {
      const png = path.join(root, "secret-source.png");
      writeFileSync(png, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/rrsAAAAASUVORK5CYII=", "base64"));
      projects.importShotTakeFromPath({ ...ids, kind: "image", sourceFilePath: png });
    }
    if (spatial) {
      const spatialBlocking = autoInferShotBlocking({ workspace: ws, shot });
      spatialBlocking.actors = [SpatialActorTrackSchema.parse({
        assetId: "person", label: "林晚", startPos: [0, 0, 0], endPos: [1, 0, 0],
      })];
      spatialBlocking.cameraEnd.position = [0, 1.2, 2];
      spatialBlocking.cameraStart.position = [0, 1.2, 4];
      projects.updateShot({ ...ids, spatialBlocking, visualPrompt: "手部特写，只拍手翻书页。" });
    }
    const packs = new ConfirmedVideoPacks(projects, queue);
    const plan = queue.preparePlan({ ...ids, kind: "video" });
    expect(plan.canRun, plan.blockingReason ?? "").toBe(true);
    const save = (p = plan) => packs.save(ids.projectId, shot.episodeId, p, root);
    expect((await save()).ok).toBe(false);
    packs.remember(plan);
    expect((await save({ ...plan, lockedInput: { ...plan.lockedInput, finalPrompt: "替换" } })).ok).toBe(false);
    expect((await packs.save(ids.projectId, "other", plan, root)).ok).toBe(false);
    const result = await save();
    expect(result.ok, result.message).toBe(true);
    const dir = result.outputDir!;
    const info = result.nativeVideo!;
    expect(info.spatialUse).toBe(spatial ? "text" : "none");
    expect(Boolean(info.firstFrameFile)).toBe(image);
    const prompt = readFileSync(path.join(dir, info.promptFile), "utf8");
    expect(prompt).toBe(plan.lockedInput.finalPrompt);
    expect(readFileSync(path.join(dir, info.manifestFile), "utf8")).not.toMatch(/dummy|invalid|secret-source|providerSnapshot|mediaPath/);
    expect(readdirSync(dir)).toHaveLength(image ? 3 : 2);
    let received: unknown;
    await expect(dispatchGenerationJob({ plan, projectDir: ws.dirPath, snapshot: JSON.parse(plan.providerSnapshotJson),
      creds: { apiKey: "dummy", secondaryKey: null, trustedBaseUrl: "https://example.invalid" },
      fetcher: async (_, init) => {
        received = JSON.parse(String(init?.body)).input;
        return new Response("{}", { status: 400 });
      }, pollIntervalMs: 1, maxPollRounds: 1, onUpdateJob: () => {} })).rejects.toThrow();
    expect(received).toEqual(image ? [
      expect.objectContaining({ type: "image", data: readFileSync(path.join(dir, info.firstFrameFile!)).toString("base64") }),
      { type: "text", text: prompt },
    ] : prompt);
    const offline = queue.preparePlan({ ...ids, kind: "video", flowExportOnly: true });
    expect(offline.providerSnapshotJson).toBe("");
    expect(offline.canRun).toBe(false);
    if (spatial) {
      expect(offline.lockedInput.finalPrompt).toContain("3D空间");
      expect(offline.visualInputs?.spatial?.text).toBe(true);
      expect(offline.visualInputs?.spatial?.cameraOnly).toBe(true);
    }
    expect((await save(offline)).ok).toBe(false);
    const local = new ConfirmedVideoPacks(projects, queue);
    local.remember(offline);
    expect((await local.save(ids.projectId, shot.episodeId, offline, root)).ok).toBe(true);
    for (const blocked of [{ ...offline, blockingReason: "空间已变" }, { ...offline, skippedStalePerformanceSheet: true }]) {
      local.remember(blocked);
      expect((await local.save(ids.projectId, shot.episodeId, blocked, root)).ok).toBe(false);
    }
    if (image && !spatial) {
      writeFileSync(path.join(ws.dirPath, plan.lockedInput.referenceMediaPath!), "changed");
    } else {
      projects.updateShot({ ...ids, visualPrompt: "风停了。" });
    }
    expect((await save()).ok).toBe(false);
    expect(calls).toBe(0);
    expect(projects.openProject(ids.projectId).jobs).toHaveLength(0);
  } finally {
    projects.closeAll();
    config.close();
    rmSync(root, { recursive: true, force: true });
  }
});
