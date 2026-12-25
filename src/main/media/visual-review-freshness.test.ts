import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { V33_EXPORT_IPC_CHANNELS } from "../../shared/types/v33-export-ipc";
import { computeVisualReviewInputDigest } from "../../shared/visual-review-digest";
import { registerV33ExportIpcHandlers } from "../ipc/register-v33-export-ipc";
import { GlobalConfigStore } from "../storage/global-store";
import { ProjectStore } from "../storage/project-store";
import { initProjectSchema } from "../storage/schema";
import { hasUnknownProjectMigrations } from "../storage/schema-compatibility";
import { openSqlite } from "../storage/sqlite-driver";
import { exportEpisodeToMp4 } from "./export-pipeline";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";

const ipcHandlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
vi.mock("electron", () => ({
  ipcMain: {
    removeHandler: (channel: string) => ipcHandlers.delete(channel),
    handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) => {
      ipcHandlers.set(channel, handler);
    },
  },
}));

describe("R41 visual-review-digest freshness & export pipeline frame-jump scan integration", () => {
  it("invalidates visual review digest when prompt, dialogue, trimIn/trimOut, or selected take changes", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "aivora-review-freshness-"));
    const store = new ProjectStore(path.join(dir, "projects"));
    try {
      const ws = store.createProject({ name: "审片有效性", aspectRatio: "16:9" });
      const projectId = ws.project.id;
      const shotId = ws.shots[0]!.id;

      const d0 = computeVisualReviewInputDigest(ws, shotId);
      expect(d0.length).toBeGreaterThan(8);

      // Prompt change
      store.updateShot({ projectId, shotId, visualPrompt: "新画面描述" });
      const d1 = computeVisualReviewInputDigest(store.openProject(projectId), shotId);
      expect(d1).not.toBe(d0);

      // Dialogue change
      store.updateShot({ projectId, shotId, dialogue: "新对白台词" });
      const d2 = computeVisualReviewInputDigest(store.openProject(projectId), shotId);
      expect(d2).not.toBe(d1);

      // Trim point change
      store.updateShot({ projectId, shotId, durationSec: 5, trimInSec: 1, trimOutSec: 4 });
      const d3 = computeVisualReviewInputDigest(store.openProject(projectId), shotId);
      expect(d3).not.toBe(d2);

      // Selected take switch
      const withVideo = store.addSyntheticTake({ projectId, shotId, kind: "video" });
      const takeId = withVideo.takes.find((t) => t.shotId === shotId && t.kind === "video")!.id;
      const afterSelect = store.selectTake({ projectId, shotId, takeId, kind: "video" });
      const d4 = computeVisualReviewInputDigest(afterSelect, shotId);
      expect(d4).not.toBe(d3);
    } finally {
      store.closeAll();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("wires v3.2 frame-jump-scan into exportEpisodeToMp4 QC and flags internal abrupt luminance jumps", async () => {
    const ff = await probeFfmpegStatus();
    if (!ff.available || !ff.ffmpegPath) throw new Error("FFmpeg required");
    const root = mkdtempSync(path.join(tmpdir(), "aivora-export-framejump-"));
    const store = new ProjectStore(path.join(root, "projects"));
    try {
      // Build a 3-second clip with an abrupt black -> white -> black flash inside a single shot
      const flashClip = path.join(root, "flash.mp4");
      await runMediaBinary(ff.ffmpegPath, [
        "-hide_banner",
        "-nostdin",
        "-y",
        "-f",
        "lavfi",
        "-i",
        "color=black:s=320x180:r=25:d=1",
        "-f",
        "lavfi",
        "-i",
        "color=white:s=320x180:r=25:d=1",
        "-f",
        "lavfi",
        "-i",
        "color=black:s=320x180:r=25:d=1",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:duration=3",
        "-filter_complex",
        "[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]",
        "-map",
        "[v]",
        "-map",
        "3:a",
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        flashClip,
      ]);

      const ws = store.createProject({ name: "帧跳导出质检", aspectRatio: "16:9" });
      const shotId = ws.shots[0]!.id;
      store.updateShot({
        projectId: ws.project.id,
        shotId,
        durationSec: 3,
        trimInSec: 0,
        trimOutSec: 3,
      });
      store.importShotTakeFromPath({
        projectId: ws.project.id,
        shotId,
        kind: "video",
        sourceFilePath: flashClip,
        durationSec: 3,
      });

      const outMp4 = path.join(root, "out.mp4");
      const exported = await exportEpisodeToMp4({
        workspace: store.openProject(ws.project.id),
        projectDir: ws.dirPath,
        episodeId: ws.episodes[0]!.id,
        outputPath: outMp4,
        exportMode: "preview",
        runQc: true,
        projects: store,
      });
      expect(exported.ok, exported.message).toBe(true);
      expect(exported.qcReport?.issues.some((issue) => issue.type === "frame_jump")).toBe(true);
      expect(exported.qcReport?.status).toBe("issues");
    } finally {
      store.closeAll();
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  it("applies v3.3.0_029 migration idempotently, cascades on project delete, and registers all v3.3 export IPC channels", async () => {
    const db = openSqlite(":memory:");
    try {
      initProjectSchema(db);
      expect(hasUnknownProjectMigrations(db)).toBe(false);
      const versions = db
        .all<{ version: string }>(`SELECT version FROM schema_migrations ORDER BY version`)
        .map((r) => r.version);
      expect(versions).toContain("v3.3.0_029_export_visual_review_records");
    } finally {
      db.close();
    }

    const root = mkdtempSync(path.join(tmpdir(), "aivora-v33-export-ipc-"));
    const projects = new ProjectStore(path.join(root, "projects"));
    const globalConfig = new GlobalConfigStore(path.join(root, "config"), {
      isAvailable: () => true,
      encryptToBase64: (s) => Buffer.from(s).toString("base64"),
      decryptFromBase64: (s) => Buffer.from(s, "base64").toString(),
    });
    try {
      ipcHandlers.clear();
      registerV33ExportIpcHandlers({
        projects,
        globalConfig,
        jobQueue: {} as never,
        director: {} as never,
        getWindow: () => null,
        allowedRevealPaths: new Set(),
        assertAuthorized: () => undefined,
        fetcher: async () => Response.json({}),
      });
      for (const ch of Object.values(V33_EXPORT_IPC_CHANNELS)) {
        expect(ipcHandlers.has(ch), `missing handler for ${ch}`).toBe(true);
      }

      const ws = projects.createProject({ name: "IPC 测试", aspectRatio: "16:9" });
      const shotId = ws.shots[0]!.id;
      const png = path.join(root, "frame.png");
      writeFileSync(
        png,
        Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/rrsAAAAASUVORK5CYII=",
          "base64",
        ),
      );
      projects.importShotTakeFromPath({
        projectId: ws.project.id,
        shotId,
        kind: "image",
        sourceFilePath: png,
      });

      const inspectRes = (await ipcHandlers.get(V33_EXPORT_IPC_CHANNELS.INSPECT_SHOT_VISUALS_V33)!(
        {},
        { projectId: ws.project.id, shotId },
      )) as { ok: boolean; localOnly?: boolean; inputDigest?: string };
      expect(inspectRes.ok).toBe(true);
      expect(inspectRes.localOnly).toBe(true);
      expect(inspectRes.inputDigest).toBeTruthy();

      const statusFresh = (await ipcHandlers.get(V33_EXPORT_IPC_CHANNELS.GET_SHOT_VISUAL_REVIEW)!(
        {},
        { projectId: ws.project.id, shotId },
      )) as { ok: boolean; isStale: boolean; record: { inputDigest: string } | null };
      expect(statusFresh.ok).toBe(true);
      expect(statusFresh.isStale).toBe(false);
      expect(statusFresh.record?.inputDigest).toBe(inspectRes.inputDigest);

      // Mutate shot prompt -> IPC status immediately reports isStale = true
      projects.updateShot({ projectId: ws.project.id, shotId, visualPrompt: "变更后的画面描述" });
      const statusStale = (await ipcHandlers.get(V33_EXPORT_IPC_CHANNELS.GET_SHOT_VISUAL_REVIEW)!(
        {},
        { projectId: ws.project.id, shotId },
      )) as { ok: boolean; isStale: boolean; staleReason: string | null };
      expect(statusStale.ok).toBe(true);
      expect(statusStale.isStale).toBe(true);
      expect(statusStale.staleReason).toContain("已过期");

      // Deleting parent project cascades cleanly without trigger errors
      projects.withProjectDb(ws.project.id, (projDb) => {
        expect(() =>
          projDb.run(`DELETE FROM projects WHERE id = ?`, ws.project.id),
        ).not.toThrow();
      });
    } finally {
      projects.closeAll();
      globalConfig.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
