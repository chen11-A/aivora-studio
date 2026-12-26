import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ReadableStream } from "node:stream/web";
import { afterEach, describe, expect, it } from "vitest";
import { OAuthManager } from "../auth/auth-manager";
import { createSecretVault } from "../auth/secret-vault";
import { AUDIO_ENC, BASE_FFMPEG, VIDEO_ENC } from "../media/ffmpeg-presets";
import { probeFfmpegStatus, runMediaBinary } from "../media/ffmpeg-locator";
import {
  downloadVerifiedRemoteMp4,
  pollAsyncVideoTask,
} from "../providers/video-task-runtime";
import { GlobalConfigStore } from "../storage/global-store";
import { ProjectStore } from "../storage/project-store";
import { extractPreviousShotTailFrame } from "../media/tail-frame-handoff";
import { detectGenerationPlanDrift } from "./plan-drift";
import { buildBatchVideoTopologicalGraph } from "./batch-dag";
import { BatchJobScheduler } from "./batch-scheduler";
import { GenerationJobQueue } from "./job-queue";
import { ProviderRateLimiter } from "./provider-rate-limiter";

const tempDirs: string[] = [];

const mockVault = createSecretVault({
  isEncryptionAvailable: () => true,
  getSelectedStorageBackend: () => "dpapi",
  encryptString: (plain) => Buffer.from(plain, "utf8"),
  decryptString: (buf) => buf.toString("utf8"),
});

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

async function buildSampleMp4Buffer(color: string): Promise<Buffer> {
  const ff = await probeFfmpegStatus();
  expect(ff.available && ff.ffmpegPath).toBeTruthy();
  const dir = mkdtempSync(path.join(tmpdir(), "aivora-m4-sample-"));
  tempDirs.push(dir);
  const outPath = path.join(dir, "sample.mp4");
  await runMediaBinary(ff.ffmpegPath!, [
    ...BASE_FFMPEG,
    "-f",
    "lavfi",
    "-i",
    `color=c=${color}:s=320x180:r=30:d=1.2`,
    "-f",
    "lavfi",
    "-i",
    "anullsrc=r=48000:cl=stereo:d=1.2",
    ...VIDEO_ENC,
    ...AUDIO_ENC,
    outPath,
  ]);
  const { readFileSync } = await import("node:fs");
  return readFileSync(outPath);
}

describe("M4 tail_match topological DAG, comfy concurrency=1, pre-POST cancel, and idempotent GET backoff/streaming", () => {
  it("holds S2 until S1 is adopted, verifies the decoded cut and blocks stale handoffs before dispatch", async () => {
    const mp4Bytes = await buildSampleMp4Buffer("navy");
    const root = mkdtempSync(path.join(tmpdir(), "aivora-m4-dag-"));
    tempDirs.push(root);
    const projects = new ProjectStore(path.join(root, "projects"));
    const globalConfig = new GlobalConfigStore(path.join(root, "global"), mockVault);
    const oauth = new OAuthManager(globalConfig, async () => undefined);

    try {
      const prov = globalConfig.saveProvider({
        name: "火山方舟 Seedance",
        protocol: "seedance-video",
        baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
        apiKey: "sk-seedance-dag",
        enabled: true,
        models: ["doubao-seedance-2-0-260128"],
      });
      expect(globalConfig.saveProviderModelsIfUnchanged(globalConfig.getProviderCredentials(prov.id, "catalog")!, prov.models)).toBe(true);
      globalConfig.updateRouting({
        script: null,
        image: null,
        video: { source: "provider", sourceId: prov.id, modelId: "doubao-seedance-2-0-260128" },
        tts: null,
      });

      const ws0 = projects.createProject({ name: "尾帧接龙DAG", aspectRatio: "16:9", stylePreset: "电影写实" });
      const projectId = ws0.project.id;
      const ep = ws0.episodes[0]!;
      const scene1 = ws0.scenes[0]!;

      // Create a second independent scene2
      const scene2Id = "sc_independent_2";
      projects.withProjectDb(projectId, (db) => {
        db.run(
          `INSERT INTO scenes (id, episode_id, order_index, title, summary) VALUES (?, ?, 1, '第二场·江心', '')`,
          scene2Id,
          ep.id,
        );
      });

      // Ensure Scene 1 has S1 -> S2 (tail_match), Scene 2 has S3
      const s1 = ws0.shots[0]!;
      const s2 = projects.createShot({ projectId, episodeId: ep.id, sceneId: scene1.id });
      const s3 = projects.createShot({ projectId, episodeId: ep.id, sceneId: scene2Id });

      const ffPng = path.join(root, "s1_ff.png");
      writeFileSync(ffPng, TINY_PNG);
      projects.importShotTakeFromPath({ projectId, shotId: s1.id, kind: "image", sourceFilePath: ffPng });
      projects.importShotTakeFromPath({ projectId, shotId: s3.id, kind: "image", sourceFilePath: ffPng });

      // Mark S1 -> S2 as tail_match; leave S2 with NO raster first frame yet (only SVG placeholder)
      projects.updateShot({
        projectId,
        shotId: s1.id,
        title: "镜1·递钥匙", durationSec: 1.2, trimInSec: 0, trimOutSec: 1.2,
        visualPrompt: "TAG_S1 雨夜递出黄铜钥匙",
        seamTransitionType: "tail_match",
      });
      projects.updateShot({
        projectId,
        shotId: s2.id,
        title: "镜2·接钥匙",
        visualPrompt: "TAG_S2 伸手接住黄铜钥匙",
      });
      projects.updateShot({
        projectId,
        shotId: s3.id,
        title: "镜3·江心远眺",
        visualPrompt: "TAG_S3 江心渡船远景",
      });

      const submitOrder: string[] = [];
      let taskSeq = 0;
      const promptByTask = new Map<string, string>();
      const bodyByTask = new Map<string, Record<string, unknown>>();

      const mockFetch: typeof fetch = async (url, init) => {
        const u = String(url);
        if (init?.method === "POST" && u.includes("/contents/generations/tasks")) {
          const parsed = JSON.parse(String(init.body ?? "{}")) as {
            content?: Array<{ type?: string; text?: string; role?: string }>;
          };
          const textItem = parsed.content?.find((c) => c.type === "text")?.text ?? "";
          const label = textItem.includes("TAG_S1")
            ? "S1"
            : textItem.includes("TAG_S2")
              ? "S2"
              : "S3";
          submitOrder.push(label);
          const tid = `task_${++taskSeq}`;
          promptByTask.set(tid, label);
          bodyByTask.set(tid, parsed as unknown as Record<string, unknown>);
          // S1 takes slightly longer so S3 runs concurrently before S1 finishes, while S2 MUST wait for S1!
          if (label === "S1") await new Promise((r) => setTimeout(r, 60));
          return new Response(JSON.stringify({ id: tid }), { status: 200 });
        }
        if (u.includes("/contents/generations/tasks/")) {
          return new Response(
            JSON.stringify({ status: "succeeded", content: { video_url: "https://cdn.example.com/out.mp4" } }),
            { status: 200 },
          );
        }
        if (u === "https://cdn.example.com/out.mp4") {
          return new Response(new Uint8Array(mp4Bytes), { status: 200 });
        }
        return new Response("not found", { status: 404 });
      };

      const queue = new GenerationJobQueue(projects, globalConfig, oauth, mockFetch, 15, 5);
      const scheduler = new BatchJobScheduler(projects, queue);
      const overview = scheduler.prepareBatchPlan({ projectId, episodeId: ep.id, mode: "video" });
      expect(overview.canRun).toBe(false);
      expect(() => scheduler.startBatchRun(overview)).toThrow();
      const batchPlan = scheduler.prepareBatchPlan({
        projectId: overview.projectId, episodeId: overview.episodeId, mode: overview.mode,
        shotIds: overview.plans.map(p => p.shotId),
      });
      expect(batchPlan.plans.map((p) => p.shotId)).toEqual([s1.id, s3.id]);
      expect(overview.pendingShotsCount).toBe(3);
      expect(queue.preparePlan({ projectId, shotId: s2.id, kind: "video" }).blockingReason).toContain("末帧接");
      const before = projects.openProject(projectId).shots.find(s => s.id === s2.id)!.selectedImageTakeId;
      scheduler.startBatchRun(batchPlan);
      for (let i = 0; i < 80; i += 1) {
        if (!scheduler.getProgress(projectId)?.running) break;
        await new Promise((r) => setTimeout(r, 40));
      }

      const finalSnap = scheduler.getProgress(projectId)!;
      expect(finalSnap.running).toBe(false);
      expect(finalSnap.completedCount, JSON.stringify(finalSnap.items)).toBe(2);
      expect(submitOrder.sort()).toEqual(["S1", "S3"]);
      const after = projects.openProject(projectId);
      expect(after.shots.find(s => s.id === s2.id)!.selectedImageTakeId).toBe(before);
      const take = after.takes.find(t => t.shotId === s1.id && t.kind === "video")!;
      const handoff = () => extractPreviousShotTailFrame({ projects, projectId, shotId: s2.id });
      expect((await handoff()).ok).toBe(false);
      projects.selectTake({ projectId, shotId: s1.id, kind: "video", takeId: take.id });
      const first = await handoff();
      expect(first.ok, first.message).toBe(true);
      const plan = () => queue.preparePlan({ projectId, shotId: s2.id, kind: "video" });
      const approved = plan();
      expect(approved.canRun, approved.blockingReason ?? "").toBe(true);
      expect(approved.visualInputs?.verifiedTailFrame).toBe(true);
      expect(projects.openProject(projectId).shots.find(s => s.id === s2.id)?.performanceSheet).toBeNull();
      const verifiedDag = buildBatchVideoTopologicalGraph(projects.openProject(projectId), [...batchPlan.plans, approved]);
      expect(verifiedDag.predecessorByShotId.get(s2.id)).toBe(s1.id);
      expect(verifiedDag.rootShotIds).toEqual([s1.id, s3.id]);
      const oldFrame = projects.openProject(projectId).shots.find(s => s.id === s2.id)!.selectedImageTakeId!;
      projects.updateShot({ projectId, shotId: s1.id, trimOutSec: 1.16 });
      expect(plan().canRun).toBe(false);
      expect(detectGenerationPlanDrift(projects.openProject(projectId), approved).drifted).toBe(true);
      expect(submitOrder).not.toContain("S2");
      expect((await handoff()).ok).toBe(true);
      const newFrame = projects.openProject(projectId).shots.find(s => s.id === s2.id)!.selectedImageTakeId!;
      projects.selectTake({ projectId, shotId: s2.id, kind: "image", takeId: oldFrame });
      expect(plan().canRun).toBe(false);
      projects.selectTake({ projectId, shotId: s2.id, kind: "image", takeId: newFrame });
      const next = scheduler.prepareBatchPlan({ projectId, episodeId: ep.id, mode: "video", shotIds: [s2.id] });
      expect(next.canRun, next.blockingReason ?? "").toBe(true);
      expect(next.plans[0]?.visualInputs?.verifiedTailFrame).toBe(true);
      scheduler.startBatchRun(next);
      for (let i = 0; i < 80 && scheduler.getProgress(projectId)?.running; i++) await new Promise(r => setTimeout(r, 40));
      expect(scheduler.getProgress(projectId)?.completedCount).toBe(1);
      const s2TaskId = [...promptByTask.entries()].find(([, lbl]) => lbl === "S2")![0];
      const s2Body = bodyByTask.get(s2TaskId) as { content: Array<{ role?: string }> };
      expect(s2Body.content.some((c) => c.role === "first_frame")).toBe(true);

      expect(submitOrder.filter(s => s === "S2")).toHaveLength(1);
    } finally {
      projects.closeAll();
      globalConfig.close();
    }
  }, 30_000);

  it("enforces comfy-worker concurrency=1 with pre-POST cancellation, and recovers from GET 502/429 via backoff + streaming SHA-256 download", async () => {
    // 1. ProviderRateLimiter + pre-acquire AbortController cancellation
    const limiter = new ProviderRateLimiter();
    const releaseFirst = await limiter.acquire("comfy-worker:p1", 1);
    expect(limiter.activeCount("comfy-worker:p1")).toBe(1);

    const abortSecond = new AbortController();
    const secondPromise = limiter.acquire("comfy-worker:p1", 1, abortSecond.signal);
    abortSecond.abort();
    await expect(secondPromise).rejects.toThrow(/已取消/);
    releaseFirst();
    expect(limiter.activeCount("comfy-worker:p1")).toBe(0);

    // 2. Idempotent GET poll 502/429 backoff recovery + web ReadableStream chunked MP4 download
    const mp4Bytes = await buildSampleMp4Buffer("darkgreen");
    const projDir = mkdtempSync(path.join(tmpdir(), "aivora-m4-stream-"));
    tempDirs.push(projDir);
    mkdirSync(path.join(projDir, "assets"), { recursive: true });

    let queryAttempts = 0;
    let dlAttempts = 0;

    const streamFetch: typeof fetch = async () => {
      dlAttempts += 1;
      if (dlAttempts === 1) {
        return new Response("Bad Gateway", { status: 502 });
      }
      if (dlAttempts === 2) {
        return new Response("Rate Limited", { status: 429, headers: { "Retry-After": "0.03" } });
      }
      const chunkSize = Math.max(256, Math.floor(mp4Bytes.length / 4));
      const stream = new ReadableStream<Uint8Array>({
        start(ctrl) {
          for (let offset = 0; offset < mp4Bytes.length; offset += chunkSize) {
            ctrl.enqueue(new Uint8Array(mp4Bytes.subarray(offset, offset + chunkSize)));
          }
          ctrl.close();
        },
      });
      return new Response(stream as unknown as ConstructorParameters<typeof Response>[0], { status: 200 });
    };

    const result = await pollAsyncVideoTask<string>({
      taskId: "task_backoff_stream_1",
      providerLabel: "测试视频源",
      pollIntervalMs: 20,
      maxPollRounds: 4,
      retryBaseDelayMs: 20,
      query: async () => {
        queryAttempts += 1;
        if (queryAttempts <= 2) {
          throw new Error("查询失败 (HTTP 502): Bad Gateway");
        }
        return { state: "succeeded", payload: "https://cdn.example.com/stream.mp4" };
      },
      download: (videoUrl) =>
        downloadVerifiedRemoteMp4(
          { url: videoUrl, projectDir: projDir, retryBaseDelayMs: 20 },
          streamFetch,
        ),
    });

    // Recovered cleanly from two 502 poll errors + 502 + 429 download errors without entering UNKNOWN!
    expect(queryAttempts).toBe(3);
    expect(dlAttempts).toBe(3);
    expect(result.mediaPath.startsWith("assets/")).toBe(true);
    expect(result.mediaSha256).toHaveLength(64);
  }, 30_000);
});
