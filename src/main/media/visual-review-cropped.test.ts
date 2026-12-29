import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createSecretVault } from "../auth/secret-vault";
import { prepareAuxiliaryAction } from "../jobs/auxiliary-approval";
import { settleBudgetEntry } from "../jobs/budget-ledger";
import { defaultProviderRateLimiter } from "../jobs/provider-rate-limiter";
import { GlobalConfigStore } from "../storage/global-store";
import { ProjectStore } from "../storage/project-store";
import { generateContactSheet } from "./contact-sheet";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";
import { inspectShotVisuals, readShotVisualReviewStatus } from "./visual-review-service";

describe("R41 visual review uses cropped trimIn/trimOut range, auxiliary approval, and digest freshness", () => {
  it("samples only the cropped blue range, honors auxiliary approval & cache invalidation, blocks mid-flight edits, and tracks staleness", async () => {
    const ff = await probeFfmpegStatus();
    if (!ff.available || !ff.ffmpegPath) throw new Error("FFmpeg required");

    const base = mkdtempSync(path.join(tmpdir(), "aivora-review-crop-"));
    const vault = createSecretVault({
      isEncryptionAvailable: () => true,
      getSelectedStorageBackend: () => "dpapi",
      encryptString: (s) => Buffer.from(s),
      decryptString: (b) => b.toString(),
    });
    const projects = new ProjectStore(path.join(base, "projects"));
    const config = new GlobalConfigStore(path.join(base, "config"), vault);
    try {
      const ws = projects.createProject({ name: "裁切审片", aspectRatio: "16:9" });
      const projectId = ws.project.id;
      const shotId = ws.shots[0]!.id;

      const provider = config.saveProvider({
        name: "mock",
        protocol: "openai-chat",
        baseUrl: "https://provider.test/v1",
        models: ["gpt-4o"],
        apiKey: "mock",
        enabled: true,
      });
      expect(config.saveProviderModelsIfUnchanged(config.getProviderCredentials(provider.id, "catalog")!, provider.models)).toBe(true);
      config.updateRouting({
        script: { source: "provider", sourceId: provider.id, modelId: "gpt-4o" },
        image: null,
        video: null,
        tts: null,
      });

      const approve = (forceRefresh = false) =>
        prepareAuxiliaryAction(projects, config, {
          kind: "visual",
          projectId,
          shotId,
          ...(forceRefresh ? { forceRefresh } : {}),
        }).approvalId;

      // Build a 6s clip: 0-3s pure RED, 3-6s pure BLUE
      const source = path.join(base, "colors.mp4");
      await runMediaBinary(ff.ffmpegPath, [
        "-nostdin",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        "color=red:s=320x180:d=3:r=30",
        "-f",
        "lavfi",
        "-i",
        "color=blue:s=320x180:d=3:r=30",
        "-filter_complex",
        "[0:v][1:v]concat=n=2:v=1:a=0[v]",
        "-map",
        "[v]",
        "-an",
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        source,
      ]);
      projects.importShotTakeFromPath({
        projectId,
        shotId,
        kind: "video",
        sourceFilePath: source,
        durationSec: 6,
      });

      // 1. Mid-queue edit while rate-limiter slots are held -> aborts BEFORE POST (0 POSTs)
      const holds = await Promise.all(
        Array.from({ length: 4 }, () =>
          defaultProviderRateLimiter.acquire(`openai-chat:${provider.id}`, 4),
        ),
      );
      try {
        let queuedPosts = 0;
        const pending = inspectShotVisuals({
          projects,
          globalConfig: config,
          approvalId: approve(true),
          projectId,
          shotId,
          forceRefresh: true,
          fetcher: async () => {
            queuedPosts += 1;
            return Response.json({});
          },
        });
        let reserved = false;
        for (let i = 0; i < 150; i += 1) {
          reserved = projects.withProjectDb(projectId, (db) =>
            Boolean(db.get("SELECT id FROM budget_ledger WHERE status = 'reserved' LIMIT 1")),
          );
          if (reserved) break;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        expect(reserved).toBe(true);
        projects.updateShot({ projectId, shotId, visualPrompt: "排队期间修改" });
        holds.forEach((release) => release());
        const queuedResult = await pending;
        expect(queuedResult.ok).toBe(false);
        expect(queuedResult.message).toContain("未发送");
        expect(queuedPosts).toBe(0);
      } finally {
        holds.forEach((release) => release());
      }

      // 2. Trim to [3, 6] (BLUE half only) and run approved VLM review
      const prompts: string[] = [];
      let uploadedImageHash = "";
      const review = async (trimIn: number, trimOut: number, dialogue: string, forceRefresh = false) => {
        projects.updateShot({
          projectId,
          shotId,
          durationSec: 6,
          trimInSec: trimIn,
          trimOutSec: trimOut,
          dialogue,
        });
        const preview = prepareAuxiliaryAction(projects, config, {
          kind: "visual",
          projectId,
          shotId,
          ...(forceRefresh ? { forceRefresh } : {}),
        });
        expect(preview.media).toContain(`${trimIn.toFixed(2)}–${trimOut.toFixed(2)}`);
        return inspectShotVisuals({
          projects,
          globalConfig: config,
          approvalId: preview.approvalId,
          projectId,
          shotId,
          forceRefresh,
          fetcher: async (_url, init) => {
            const body = JSON.parse(String(init?.body)) as {
              messages: Array<{ content: Array<{ type: string; text?: string; image_url?: { url: string } }> }>;
            };
            const textPart = body.messages[0]!.content.find((c) => c.type === "text")!.text!;
            const imgUrl = body.messages[0]!.content.find((c) => c.type === "image_url")!.image_url!.url;
            expect(textPart).toBe(preview.content);
            prompts.push(textPart);
            uploadedImageHash = createHash("sha256")
              .update(Buffer.from(imgUrl.replace(/^data:image\/\w+;base64,/, ""), "base64"))
              .digest("hex");
            return Response.json({
              choices: [
                {
                  message: {
                    content: JSON.stringify({ score: 88, issues: [], summary: "裁后画面正常" }),
                  },
                },
              ],
            });
          },
        });
      };

      const blue = await review(3, 6, "第一句");
      expect(blue.ok, blue.message).toBe(true);
      expect(blue.cached).toBe(false);
      expect(blue.sampleTimesSec).toHaveLength(9);
      expect(blue.coverage?.occlusion).toEqual("unknown");
      expect(blue.coverage?.ptsSec).toHaveLength(90);
      expect(blue.sampleTimesSec!.every(t => blue.coverage?.ptsSec.includes(t))).toBe(true);
      expect(readShotVisualReviewStatus(projects, projectId, shotId, config.getSnapshot()).record?.coverage)
        .toEqual(blue.coverage);
      expect(blue.sampleTimesSec!.every((t) => t >= 3 && t <= 6)).toBe(true);

      // Verify uploaded contact sheet bytes match a [3, 6] contact sheet (NOT [0, 3])
      const wsNow = projects.openProject(projectId);
      const videoTake = wsNow.takes.find((t) => t.shotId === shotId && t.kind === "video")!;
      const takePath = path.join(wsNow.dirPath, videoTake.mediaPath);
      const sha = createHash("sha256").update(readFileSync(takePath)).digest("hex");
      const blueSheet = await generateContactSheet({
        mediaAbsPath: takePath,
        mediaSha256: sha,
        cacheDir: path.join(base, "verify-cs"),
        startSec: 3,
        endSec: 6,
        frameCount: 9,
        cols: 3,
        tileWidth: 320,
      });
      const redSheet = await generateContactSheet({
        mediaAbsPath: takePath,
        mediaSha256: sha,
        cacheDir: path.join(base, "verify-cs"),
        startSec: 0,
        endSec: 3,
        frameCount: 9,
        cols: 3,
        tileWidth: 320,
      });
      const blueHash = createHash("sha256").update(readFileSync(blueSheet.imagePath)).digest("hex");
      const redHash = createHash("sha256").update(readFileSync(redSheet.imagePath)).digest("hex");
      expect(uploadedImageHash).toBe(blueHash);
      expect(uploadedImageHash).not.toBe(redHash);

      // Persisted status is FRESH right after review
      const freshStatus = readShotVisualReviewStatus(
        projects,
        projectId,
        shotId,
        config.getSnapshot(),
      );
      expect(freshStatus.ok).toBe(true);
      expect(freshStatus.record).not.toBeNull();
      expect(freshStatus.isStale).toBe(false);

      // Re-running unchanged hits cache (0 new POSTs)
      const cached = await review(3, 6, "第一句");
      expect(cached.ok).toBe(true);
      expect(cached.cached).toBe(true);
      expect(prompts).toHaveLength(1);

      // Changing dialogue immediately marks persisted review STALE ("已过期") and invalidates cache
      projects.updateShot({ projectId, shotId, dialogue: "另一句" });
      const staleAfterDialogue = readShotVisualReviewStatus(
        projects,
        projectId,
        shotId,
        config.getSnapshot(),
      );
      expect(staleAfterDialogue.isStale).toBe(true);
      expect(staleAfterDialogue.staleReason).toContain("已过期");

      // Changing trim point ALSO marks persisted review stale
      const refreshed = await review(3, 6, "另一句");
      expect(refreshed.ok).toBe(true);
      expect(refreshed.cached).toBe(false);
      expect(prompts).toHaveLength(2);
      projects.updateShot({ projectId, shotId, trimInSec: 2, trimOutSec: 5 });
      const staleAfterTrim = readShotVisualReviewStatus(
        projects,
        projectId,
        shotId,
        config.getSnapshot(),
      );
      expect(staleAfterTrim.isStale).toBe(true);

      // Settle unknown_hold rows before testing mid-flight mutation rejection
      projects.withProjectDb(projectId, (db) => {
        for (const row of db.all<{ id: string }>(
          "SELECT id FROM budget_ledger WHERE status = 'unknown_hold'",
        )) {
          settleBudgetEntry(db, row.id, "succeeded", { actualCents: 0 });
        }
      });

      // 3. Mid-flight edit during remote fetch rejects stale reply
      const staleMidFlight = await inspectShotVisuals({
        projects,
        globalConfig: config,
        approvalId: approve(true),
        projectId,
        shotId,
        forceRefresh: true,
        fetcher: async () => {
          projects.updateShot({ projectId, shotId, dialogue: "审片期间修改" });
          return Response.json({
            choices: [
              {
                message: {
                  content: JSON.stringify({ score: 99, issues: [], summary: "旧结果" }),
                },
              },
            ],
          });
        },
      });
      expect(staleMidFlight.ok).toBe(false);
      expect(staleMidFlight.message).toContain("变化");
    } finally {
      projects.closeAll();
      config.close();
      rmSync(base, { recursive: true, force: true });
    }
  }, 60_000);
});
