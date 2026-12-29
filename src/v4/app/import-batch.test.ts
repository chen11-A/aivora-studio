import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, afterEach, it, describe, expect } from "vitest";
import { createProject, openProject, type ProjectRepository, type ProjectAsset } from "../core";
import { runMedia } from "../media/process";
import { importProjectBatch } from "./import-batch";
const tools = { ffmpegPath: process.env.AIVORA_FFMPEG_PATH || process.env.FFMPEG_PATH || "ffmpeg",
  ffprobePath: process.env.AIVORA_FFPROBE_PATH || process.env.FFPROBE_PATH || "ffprobe" };

describe("actual worker batch import registration", () => {
  let root: string, project: string, repo: ProjectRepository<null>;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "aivora-import-batch-")); project = join(root, "工程");
    repo = createProject(project, { title: "批量导入", timeline: null });
  });
  afterEach(async () => { repo.close(); await rm(root, { force: true, recursive: true }); });
  async function video(name: string, color: string) {
    const file = join(root, name);
    await runMedia(tools.ffmpegPath, ["-v", "error", "-f", "lavfi", "-i", `color=c=${color}:s=32x32:r=30:d=0.2`,
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-threads", "1", "-r", "30", "-video_track_timescale", "240000", file]);
    return file;
  }
  it("valid first + corrupt second returns no hidden revision, no asset records and no source overwrite; valid batch one undo/reopen", async () => {
    const one = await video("一.mp4", "red"), two = await video("二.mp4", "blue");
    const broken = join(root, "损坏.mp4"); await writeFile(broken, Buffer.from("not a video"));
    const original = await readFile(one);
    const base = repo.snapshot();
    await expect(importProjectBatch(repo, [one, broken], undefined, base.revision, "bad-batch", tools))
      .rejects.toThrow("整批素材未登记");
    expect(repo.snapshot()).toEqual(base);
    expect(await readFile(one)).toEqual(original);
    // Re-use the same CAS bytes left by failed preparation without treating them as registered.
    const imported = await importProjectBatch(repo, [one, two], undefined, base.revision, "good-batch", tools);
    expect(imported.revision).toBe(base.revision + 1);
    expect(imported.assets).toHaveLength(2);
    expect(await repo.verifyAssets()).toEqual([]);
    repo.close(); repo = openProject(project);
    expect(repo.snapshot()).toEqual(imported);
    const undone = repo.undo(imported.revision, "undo-import");
    expect(undone.assets).toEqual([]);
    expect(undone.canUndo).toBe(false);
    const redone = repo.redo(undone.revision, "redo-import");
    expect(redone.assets).toEqual(imported.assets);
    expect(await repo.verifyAssets()).toEqual([]);
  }, 30_000);
  it("duplicate already registered asset is unchanged and invalid second registration rolls back all", async () => {
    const one = await video("一.mp4", "red"), two = await video("二.mp4", "blue");
    const first = await importProjectBatch(repo, [one], undefined, 0, "single", tools);
    const imported = await importProjectBatch(repo, [one, two, two], undefined, first.revision, "duplicate-batch", tools);
    expect(imported.assets).toHaveLength(2);
    expect(repo.undo(imported.revision, "undo-duplicate").assets).toEqual(first.assets);
    const existing = first.assets[0]!;
    const second = imported.assets[1]!;
    const missing: ProjectAsset = { ...second, id: "missing", relativePath: `media/${"0".repeat(64)}.media`, sha256: "0".repeat(64) };
    const before = repo.snapshot();
    expect(() => repo.execute({ expectedRevision: before.revision, operationId: "direct-invalid",
      command: { type: "addAssets", assets: [existing, second, missing] } })).toThrow();
    expect(repo.snapshot()).toEqual(before);
  }, 30_000);
});
