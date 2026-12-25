import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { ProjectStore } from "../storage/project-store";
import { readProjectExportOptions, saveProjectExportOptions } from "../storage/project-export-options";
import { loadMultiEpisodeQueue, runOrResumeMultiEpisodeExport } from "./multi-episode-exporter";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";

it("passes output options to batch exports and refuses reuse after options change", async () => {
  const base = mkdtempSync(path.join(tmpdir(), "aivora-batch-options-"));
  const store = new ProjectStore(path.join(base, "projects"));
  try {
    const ws = store.createProject({ name: "批量方案", aspectRatio: "16:9" });
    const calls: unknown[] = [];
    const exporter = async (args: { outputPath: string; outputOptions?: unknown }) => {
      calls.push(args.outputOptions); writeFileSync(args.outputPath, `mock-${calls.length}`);
      return { ok: true, outputPath: args.outputPath, message: "ok" };
    };
    const options = { aigcLabeling: true, aigcLabelText: "AI", autoRoomTone: true, encoderPreference: "cpu_only" as const };
    const baseInput = { projects: store, projectId: ws.project.id, episodeIds: [ws.episodes[0]!.id], outputDir: path.join(base, "out"), exportMode: "preview" as const, exporter };
    const first = await runOrResumeMultiEpisodeExport({ ...baseInput, outputOptions: options });
    expect(first.ok).toBe(true);
    expect(calls).toEqual([options]);
    expect(loadMultiEpisodeQueue(store, ws.project.id, first.queue.queueId)?.outputOptions).toEqual(options);
    const reused = await runOrResumeMultiEpisodeExport({ ...baseInput, queueId: first.queue.queueId, outputOptions: options });
    expect(reused.skippedVerifiedCount).toBe(1);
    const changed = await runOrResumeMultiEpisodeExport({ ...baseInput, queueId: first.queue.queueId, outputOptions: { ...options, aigcLabeling: false } });
    expect(changed.rerenderedCount).toBe(1);
    expect(calls).toHaveLength(2);
  } finally { store.closeAll(); rmSync(base, { recursive: true, force: true }); }
});


it("stops the queue when the saved project output options change during rendering", async () => {
  const base = mkdtempSync(path.join(tmpdir(), "aivora-batch-options-change-"));
  const store = new ProjectStore(path.join(base, "projects"));
  try {
    const ws = store.createProject({ name: "方案变更", aspectRatio: "16:9" });
    const second = store.createEpisode(ws.project.id, "第二集");
    const initial = readProjectExportOptions(store, ws.project.id);
    let calls = 0;
    const result = await runOrResumeMultiEpisodeExport({
      projects: store, projectId: ws.project.id, episodeIds: [ws.episodes[0]!.id, second.id],
      outputDir: path.join(base, "out"), exportMode: "preview", outputOptions: initial.options,
      expectedOptionsRevision: initial.revision,
      exporter: async ({ outputPath }) => {
        calls += 1;
        writeFileSync(outputPath, "old output remains");
        saveProjectExportOptions(store, ws.project.id, { ...initial.options, aigcLabeling: true }, initial.revision);
        return { ok: true, outputPath, message: "ok" };
      },
    });
    expect(result.ok).toBe(false);
    expect(calls).toBe(1);
    expect(result.failedEpisodeIds).toHaveLength(2);
    expect(result.queue.items[0]!.errorMessage).toContain("已变更");
    expect(result.queue.items[1]!.errorMessage).toContain("已变更");
  } finally { store.closeAll(); rmSync(base, { recursive: true, force: true }); }
});


it("renders a batch with AIGC metadata and rerenders changed options without replacing the old file", async () => {
  const base = mkdtempSync(path.join(tmpdir(), "aivora-batch-real-options-"));
  const store = new ProjectStore(path.join(base, "projects"));
  try {
    const ff = await probeFfmpegStatus();
    expect(ff.available).toBe(true);
    const clip = path.join(base, "source.mp4");
    await runMediaBinary(ff.ffmpegPath!, ["-hide_banner", "-nostdin", "-y", "-f", "lavfi", "-i", "color=c=blue:s=320x180:r=30:d=1", "-f", "lavfi", "-i", "sine=frequency=440:duration=1", "-t", "1", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", clip]);
    const ws = store.createProject({ name: "真实批量选项", aspectRatio: "16:9" });
    const shot = ws.shots[0]!;
    store.updateShot({ projectId: ws.project.id, shotId: shot.id, durationSec: 1 });
    store.importShotTakeFromPath({ projectId: ws.project.id, shotId: shot.id, kind: "video", sourceFilePath: clip });
    const second = store.createEpisode(ws.project.id, "second");
    const updated = store.openProject(ws.project.id);
    const scene = updated.scenes.find((item) => item.episodeId === second.id)!;
    const secondShot = updated.shots.find((item) => item.episodeId === second.id) ?? store.createShot({ projectId: ws.project.id, episodeId: second.id, sceneId: scene.id });
    store.updateShot({ projectId: ws.project.id, shotId: secondShot.id, durationSec: 1 });
    store.importShotTakeFromPath({ projectId: ws.project.id, shotId: secondShot.id, kind: "video", sourceFilePath: clip });
    const options = { aigcLabeling: true, aigcLabelText: "AI", autoRoomTone: false, encoderPreference: "cpu_only" as const };
    const input = { projects: store, projectId: ws.project.id, episodeIds: [ws.episodes[0]!.id, second.id], outputDir: path.join(base, "out"), exportMode: "preview" as const, outputOptions: options, mergeAll: true };
    const first = await runOrResumeMultiEpisodeExport(input);
    expect(first.ok, first.message).toBe(true);
    const firstPath = first.queue.items[0]!.outputPath!;
    const probe = await runMediaBinary(ff.ffprobePath!, ["-v", "error", "-show_entries", "format_tags=comment", "-of", "json", firstPath]);
    expect(probe.stdout).toContain("AIGC-Generated");
    const mergedProbe = await runMediaBinary(ff.ffprobePath!, ["-v", "error", "-show_entries", "format_tags=comment", "-of", "json", first.mergedOutputPath!]);
    expect(mergedProbe.stdout).toContain("AIGC-Generated");
    const changed = await runOrResumeMultiEpisodeExport({ ...input, queueId: first.queue.queueId, outputOptions: { ...options, aigcLabeling: false } });
    expect(changed.ok, changed.message).toBe(true);
    expect(changed.rerenderedCount).toBe(2);
    expect(changed.queue.items[0]!.outputPath).not.toBe(firstPath);
    expect((await runMediaBinary(ff.ffprobePath!, ["-v", "error", "-show_entries", "format_tags=comment", "-of", "json", firstPath])).stdout).toContain("AIGC-Generated");
  } finally { store.closeAll(); rmSync(base, { recursive: true, force: true }); }
}, 120000);
