import { buildOfflinePerformanceSheet } from "../skills/performance-sheet";
import { linkFlowReturn } from "./flow-return";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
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
    expect(config.saveProviderModelsIfUnchanged(config.getProviderCredentials(provider.id, "catalog")!, provider.models)).toBe(true);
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
    if (image && !spatial) {
      projects.updateShot({ ...ids, visualPrompt: "只拍手，手指按住纸角，沿书页抽出信纸一半。" });
      const edited = projects.openProject(ids.projectId);
      projects.updateShot({ ...ids, performanceSheet: buildOfflinePerformanceSheet(edited, edited.shots[0]!) });
    }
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
    const expired = new ConfirmedVideoPacks(projects, queue);
    expired.remember(offline);
    const later = Date.now() + 16 * 60_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(later);
    try {
      expired.remember(offline);
      expect((await expired.save(ids.projectId, shot.episodeId, offline, root)).ok).toBe(false);
    } finally { clock.mockRestore(); }
    local.remember(offline);
    expect((await local.save(ids.projectId, shot.episodeId, offline, root)).ok).toBe(true);
    const manifest = JSON.parse(readFileSync(path.join(dir, info.manifestFile), "utf8"));
    expect(manifest.binding).toMatchObject({ ...ids, episodeId: shot.episodeId,
      lines: prompt.split(/\r?\n/).length, inputSha256: plan.inputSha256 });
    if (image && !spatial) {
      const ff = await probeFfmpegStatus();
      if (!ff.ffmpegPath || !ff.ffprobePath) throw Error("FFmpeg and FFprobe required");
      const output = await local.save(ids.projectId, shot.episodeId, offline, root);
      const file = path.join(output.outputDir!, "manifest.json");
      const source = path.join(root, "unrelated-name.mp4");
      const target = { ...ids, episodeId: shot.episodeId };
      const accept = async () => true;
      const link = (confirm = accept) => linkFlowReturn(projects, local, target, file, source, confirm);
      const movie = async () => runMediaBinary(ff.ffmpegPath!, ["-y", "-v", "error", "-f", "lavfi",
        "-i", "color=blue:s=90x160:r=24:d=4", "-c:v", "libx264", source]);
      await movie();
      const original = readFileSync(file);
      const parsed = JSON.parse(original.toString());
      const { binding, ...old } = parsed;
      expect(binding.handoff.channel).toBe("google-flow-manual");
      writeFileSync(file, JSON.stringify({ ...parsed, binding: { ...binding,
        handoff: { ...binding.handoff, channel: "other" } } }));
      await expect(link()).rejects.toThrow(/不一致/);
      writeFileSync(file, original);
      let detail = "";
      await linkFlowReturn(projects, local, target, file, source, async message => { detail = message; return false; });
      expect(detail).toContain("归属待核");
      expect(detail).toContain("不会自动重发");
      const time = vi.spyOn(Date, "now");
      try {
        await expect(link(async () => {
          time.mockReturnValue(Date.now() + 16 * 60_000);
          return true;
        })).rejects.toThrow(/过期/);
      } finally { time.mockRestore(); }
      expect(binding.performance.used).toBe(true);
      expect(binding.performance.digest).toBeTruthy();
      expect(binding.lines).toBe(offline.lockedInput.finalPrompt.split(/\r?\n/).length);
      for (const bad of [{ projectId: "other" }, { episodeId: "other" }, { shotId: "other" }]) {
        await expect(linkFlowReturn(projects, local, { ...target, ...bad }, file, source, accept)).rejects.toThrow(/不属于/);
      }
      writeFileSync(file, JSON.stringify({ ...parsed, binding: { ...binding, performance: { used: false } } }));
      await expect(link()).rejects.toThrow(/不一致/);
      writeFileSync(file, JSON.stringify(old));
      expect((await link()).ok).toBe(false);
      writeFileSync(file, JSON.stringify({ ...parsed, binding: { ...binding, shotId: "wrong" } }));
      await expect(link()).rejects.toThrow(/不属于/);
      writeFileSync(file, JSON.stringify({ ...parsed, model: "changed" }));
      await expect(link()).rejects.toThrow(/不一致/);
      writeFileSync(file, original);
      const frame = path.join(output.outputDir!, output.nativeVideo!.firstFrameFile!);
      const bytes = readFileSync(frame);
      writeFileSync(frame, "changed");
      await expect(link()).rejects.toThrow(/替换/);
      writeFileSync(frame, bytes);
      const txt = path.join(output.outputDir!, info.promptFile);
      writeFileSync(txt, offline.lockedInput.finalPrompt + " ");
      await expect(link()).rejects.toThrow(/替换/);
      writeFileSync(txt, offline.lockedInput.finalPrompt);
      expect((await link(async () => false)).ok).toBe(false);
      await expect(link(async () => { writeFileSync(source, "changed"); return true; })).rejects.toThrow(/改变/);
      await movie();
      projects.closeAll();
      const before = projects.openProject(ids.projectId);
      const attempts = await Promise.allSettled([link(), link()]);
      expect(attempts.filter(a => a.status === "fulfilled" && a.value.ok)).toHaveLength(1);
      expect(attempts.filter(a => a.status === "rejected" && /重复认领/.test(String(a.reason)))).toHaveLength(1);
      projects.closeAll();
      const after = projects.openProject(ids.projectId);
      expect(after.takes).toHaveLength(before.takes.length + 1);
      expect(after.shots).toEqual(before.shots);
      const candidate = after.takes.find(t => t.providerInfo.includes("Flow 手动关联"));
      expect(candidate?.providerInfo).toContain("归属待核");
      expect(candidate?.promptSnapshot).toBe(offline.lockedInput.finalPrompt);
      expect(candidate?.durationSec).toBe(4);
      expect(candidate?.isSelected).toBe(false);
      await expect(link()).rejects.toThrow(/重复认领/);
      await expect(link(async () => {
        projects.updateShot({ ...ids, visualPrompt: "动作已改变" });
        return true;
      })).rejects.toThrow(/不一致|失效/);
    }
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
}, 30_000);
