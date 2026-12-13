import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, truncateSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { IPC_CHANNELS } from "../../shared/ipc-contract";
import type { RunMultiEpisodeDeliveryInput, RunMultiEpisodeDeliveryResult } from "../../shared/types/delivery";
import { registerDeliveryIpcHandlers } from "../ipc/register-delivery-ipc";
import { sha256FileSyncChunked } from "../storage/cas-file";
import { ProjectStore } from "../storage/project-store";
import * as ffmpegLocator from "./ffmpeg-locator";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";
import { loadMultiEpisodeQueue } from "./multi-episode-exporter";

type DeliveryHandler = (event: unknown, input: RunMultiEpisodeDeliveryInput) => Promise<RunMultiEpisodeDeliveryResult>;
const { handlers } = vi.hoisted(() => ({ handlers: new Map<string, DeliveryHandler>() }));
vi.mock("electron", () => ({
  ipcMain: {
    handle: (channel: string, handler: DeliveryHandler) => handlers.set(channel, handler),
    removeHandler: (channel: string) => handlers.delete(channel),
  },
}));

const tempRoots: string[] = [];
const stores: ProjectStore[] = [];

afterEach(() => {
  stores.splice(0).forEach((store) => store.closeAll());
  tempRoots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true }));
  handlers.clear();
  vi.restoreAllMocks();
});

function wireDesktopDelivery(projects: ProjectStore) {
  registerDeliveryIpcHandlers({ projects, allowedRevealPaths: new Set(), assertAuthorized: () => {} });
  return (input: RunMultiEpisodeDeliveryInput) => handlers.get(IPC_CHANNELS.DELIVERY_RUN_MULTI_EPISODE)!({}, input);
}

async function exportTwoEpisodes() {
  const ff = await probeFfmpegStatus();
  expect(ff.available).toBe(true);
  const root = mkdtempSync(path.join(tmpdir(), "aivora-多集合片 "));
  tempRoots.push(root);
  const workspaceRoot = path.join(root, "作品库");
  const store = new ProjectStore(workspaceRoot);
  stores.push(store);
  const project = store.createProject({ name: "两集合片回归", aspectRatio: "16:9" });
  const projectId = project.project.id;
  const episodeIds = [project.episodes[0]!.id, store.createEpisode(projectId, "第 2 集").id];
  const workspace = store.openProject(projectId);

  for (const [index, episodeId] of episodeIds.entries()) {
    const clip = path.join(root, `素材 ${index + 1}.mp4`);
    await runMediaBinary(ff.ffmpegPath!, [
      "-hide_banner", "-nostdin", "-y",
      "-f", "lavfi", "-i", `color=c=${index === 0 ? "blue" : "orange"}:s=320x180:r=30:d=0.6`,
      "-f", "lavfi", "-i", `sine=frequency=${440 + index * 220}:sample_rate=48000:duration=0.6`,
      "-t", "0.6", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", clip,
    ]);
    const scene = workspace.scenes.find((item) => item.episodeId === episodeId)!;
    const existing = workspace.shots.find((shot) => shot.episodeId === episodeId);
    const shot = existing ?? store.createShot({ projectId, episodeId, sceneId: scene.id });
    store.updateShot({ projectId, shotId: shot.id, durationSec: 0.6 });
    store.importShotTakeFromPath({ projectId, shotId: shot.id, kind: "video", sourceFilePath: clip });
  }

  const options = {
    projectId, episodeIds, outputDir: path.join(workspace.dirPath, "exports", "交付 成片"),
    mergeAll: true, exportMode: "preview" as const,
  };
  // Use the delivery drawer's real IPC handler and episode exporter; only Electron transport is stubbed.
  const initial = await wireDesktopDelivery(store)(options);
  expect(initial.message).toContain("多集导出完成");
  expect(initial.rerenderedCount).toBe(2);
  const queueId = initial.queue!.queueId;
  const original = initial.mergedOutputPath!;
  const episodeFiles = initial.queue!.items.map(({ outputPath }) => ({
    outputPath: outputPath!,
    mtimeMs: statSync(outputPath!).mtimeMs,
    sha: sha256FileSyncChunked(outputPath!),
  }));

  store.closeAll();
  const reopened = new ProjectStore(workspaceRoot);
  stores.push(reopened);
  const runDelivery = wireDesktopDelivery(reopened);
  return {
    projectId, queueId, original, episodeFiles, reopened, ff,
    resume: () => runDelivery({ ...options, queueId }),
  };
}

function requireUnchangedEpisodes(fixture: Awaited<ReturnType<typeof exportTwoEpisodes>>) {
  for (const { outputPath, mtimeMs, sha } of fixture.episodeFiles) {
    expect(statSync(outputPath).mtimeMs).toBe(mtimeMs);
    expect(sha256FileSyncChunked(outputPath)).toBe(sha);
  }
  fixture.reopened.withProjectDb(fixture.projectId, (db) => {
    expect(db.get("SELECT COUNT(*) AS n FROM multi_episode_export_queues")).toEqual({ n: 1 });
    expect(db.get("SELECT COUNT(*) AS n FROM jobs")).toEqual({ n: 0 });
    expect(db.get("SELECT COUNT(*) AS n FROM budget_ledger")).toEqual({ n: 0 });
  });
}

it("reopens a completed queue and persists the checked merged path and checksum after reuse", async () => {
  const fixture = await exportTwoEpisodes();
  const previousMtime = statSync(fixture.original).mtimeMs;
  const reused = await fixture.resume();
  expect(reused.ok).toBe(true);
  expect(reused.rerenderedCount).toBe(0);
  expect(reused.skippedVerifiedCount).toBe(2);
  expect(reused.mergedOutputPath).toBe(fixture.original);
  expect(statSync(fixture.original).mtimeMs).toBe(previousMtime);
  expect(loadMultiEpisodeQueue(fixture.reopened, fixture.projectId, fixture.queueId)).toMatchObject({
    status: "completed", mergedOutputPath: fixture.original, mergedOutputSha256: sha256FileSyncChunked(fixture.original),
  });
  requireUnchangedEpisodes(fixture);
});

it.each(["truncated", "replaced", "legacy without SHA", "missing"] as const)(
  "rebuilds only the unverified compilation (%s) without touching any existing final file",
  async (damage) => {
    const fixture = await exportTwoEpisodes();
    const expectedSha = sha256FileSyncChunked(fixture.original);
    if (damage === "truncated") truncateSync(fixture.original, 0);
    if (damage === "replaced") copyFileSync(fixture.episodeFiles[0]!.outputPath, fixture.original);
    if (damage === "missing") rmSync(fixture.original);
    if (damage === "legacy without SHA") {
      fixture.reopened.withProjectDb(fixture.projectId, (db) => {
        const row = db.get<{ items_json: string }>(
          "SELECT items_json FROM multi_episode_export_queues WHERE queue_id = ?", fixture.queueId,
        )!;
        const old = JSON.parse(row.items_json) as Record<string, unknown>;
        delete old.mergedOutputSha256;
        db.run(
          "UPDATE multi_episode_export_queues SET items_json = ? WHERE queue_id = ?",
          JSON.stringify(old), fixture.queueId,
        );
      });
    }
    const previousBytes = existsSync(fixture.original) ? readFileSync(fixture.original) : null;

    const repaired = await fixture.resume();
    expect(repaired.ok).toBe(true);
    expect(repaired.rerenderedCount).toBe(0);
    expect(repaired.skippedVerifiedCount).toBe(2);
    const merged = repaired.mergedOutputPath!;
    if (previousBytes !== null) {
      expect(merged).not.toBe(fixture.original);
      expect(readFileSync(fixture.original)).toEqual(previousBytes);
    }
    expect(statSync(merged).size).toBeGreaterThan(0);
    expect(sha256FileSyncChunked(merged)).toBe(expectedSha);
    await runMediaBinary(fixture.ff.ffmpegPath!, ["-v", "error", "-xerror", "-i", merged, "-map", "0:v", "-map", "0:a", "-f", "null", "-"]);
    expect(loadMultiEpisodeQueue(fixture.reopened, fixture.projectId, fixture.queueId)).toMatchObject({
      status: "completed", mergedOutputPath: merged, mergedOutputSha256: expectedSha,
    });
    requireUnchangedEpisodes(fixture);
  },
);

it("reports only the compilation as failed when it needs repair but FFmpeg is unavailable", async () => {
  const fixture = await exportTwoEpisodes();
  truncateSync(fixture.original, 0);
  vi.spyOn(ffmpegLocator, "probeFfmpegStatus").mockResolvedValue({
    available: false, ffmpegPath: null, ffprobePath: null, version: null, message: "找不到 FFmpeg。",
  });
  const report = await fixture.resume();
  expect(report).toMatchObject({
    ok: false, mergedOutputPath: null, skippedVerifiedCount: 2, rerenderedCount: 0, failedEpisodeIds: [],
  });
  expect(report.message).toContain("分集已导出，但合并成片时找不到 FFmpeg");
  expect(loadMultiEpisodeQueue(fixture.reopened, fixture.projectId, fixture.queueId)).toMatchObject({
    status: "partial_failed", mergedOutputPath: null, mergedOutputSha256: null,
  });
  expect(statSync(fixture.original).size).toBe(0);
  requireUnchangedEpisodes(fixture);
});
