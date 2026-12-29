import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  readProjectExportOptions,
  saveProjectExportOptions,
} from "../storage/project-export-options";
import { ProjectStore } from "../storage/project-store";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";
import {
  loadMultiEpisodeQueue,
  runOrResumeMultiEpisodeExport,
} from "./multi-episode-exporter";
import { isPassingTechQcReport, scanMultiEpisodeMergedFrameJumps } from "./multi-episode-qc";

describe("R39 multi-episode batch export inherits project export options", () => {
  it("automatically inherits saved project_export_options, records revision/sha256, and refuses reuse after options change", async () => {
    const base = mkdtempSync(path.join(tmpdir(), "aivora-batch-options-"));
    const store = new ProjectStore(path.join(base, "projects"));
    try {
      const ws = store.createProject({ name: "批量方案", aspectRatio: "16:9" });
      const epId = ws.episodes[0]!.id;
      const savedV1 = saveProjectExportOptions(
        store,
        ws.project.id,
        {
          aigcLabeling: true,
          aigcLabelText: "AI出品测试",
          autoRoomTone: true,
          encoderPreference: "cpu_only",
        },
        0,
      );
      expect(savedV1.revision).toBe(1);

      const calls: unknown[] = [];
      const exporter = async (args: { outputPath: string; outputOptions?: unknown }) => {
        calls.push(args.outputOptions);
        writeFileSync(args.outputPath, `mock-${calls.length}`);
        return { ok: true, outputPath: args.outputPath, message: "ok" };
      };

      const baseInput = {
        projects: store,
        projectId: ws.project.id,
        episodeIds: [epId],
        outputDir: path.join(base, "out"),
        exportMode: "preview" as const,
        exporter,
      };

      // Omit outputOptions: exporter MUST inherit saved project_export_options from DB!
      const first = await runOrResumeMultiEpisodeExport(baseInput);
      expect(first.ok).toBe(true);
      expect(calls).toEqual([savedV1.options]);
      const loaded = loadMultiEpisodeQueue(store, ws.project.id, first.queue.queueId)!;
      expect(loaded.outputOptions).toEqual(savedV1.options);
      expect(loaded.optionsRevision).toBe(1);
      expect(loaded.optionsContentSha256).toBe(savedV1.contentSha256);
      expect(loaded.items[0]?.optionsRevision).toBe(1);
      expect(loaded.items[0]?.optionsContentSha256).toBe(savedV1.contentSha256);

      // Resume with identical saved options -> reuses verified output (0 re-render)
      const reused = await runOrResumeMultiEpisodeExport({
        ...baseInput,
        queueId: first.queue.queueId,
      });
      expect(reused.skippedVerifiedCount).toBe(1);
      expect(reused.rerenderedCount).toBe(0);
      expect(calls).toHaveLength(1);

      // Update saved project options -> resume MUST NOT reuse old output and MUST preserve old file
      const firstPath = first.queue.items[0]!.outputPath!;
      const savedV2 = saveProjectExportOptions(
        store,
        ws.project.id,
        { ...savedV1.options, aigcLabeling: false },
        savedV1.revision,
      );
      const changed = await runOrResumeMultiEpisodeExport({
        ...baseInput,
        queueId: first.queue.queueId,
      });
      expect(changed.ok).toBe(true);
      expect(changed.skippedVerifiedCount).toBe(0);
      expect(changed.rerenderedCount).toBe(1);
      expect(changed.queue.optionsRevision).toBe(2);
      expect(changed.queue.optionsContentSha256).toBe(savedV2.contentSha256);
      expect(changed.queue.items[0]?.outputPath).not.toBe(firstPath);
      expect(existsSync(firstPath)).toBe(true);
      expect(calls).toHaveLength(2);
    } finally {
      store.closeAll();
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("stops subsequent episodes when project output options change mid-run while keeping completed file", async () => {
    const base = mkdtempSync(path.join(tmpdir(), "aivora-batch-options-change-"));
    const store = new ProjectStore(path.join(base, "projects"));
    try {
      const ws = store.createProject({ name: "方案变更", aspectRatio: "16:9" });
      const second = store.createEpisode(ws.project.id, "第二集");
      const initial = readProjectExportOptions(store, ws.project.id);
      let calls = 0;
      let firstWrittenPath = "";
      const result = await runOrResumeMultiEpisodeExport({
        projects: store,
        projectId: ws.project.id,
        episodeIds: [ws.episodes[0]!.id, second.id],
        outputDir: path.join(base, "out"),
        exportMode: "preview",
        exporter: async ({ outputPath }) => {
          calls += 1;
          firstWrittenPath = outputPath;
          writeFileSync(outputPath, "old output remains");
          saveProjectExportOptions(
            store,
            ws.project.id,
            { ...initial.options, aigcLabeling: true },
            initial.revision,
          );
          return { ok: true, outputPath, message: "ok" };
        },
      });
      expect(result.ok).toBe(false);
      expect(calls).toBe(1);
      expect(existsSync(firstWrittenPath)).toBe(true);
      expect(result.failedEpisodeIds).toHaveLength(2);
      expect(result.queue.items[0]!.errorMessage).toContain("已变更");
      expect(result.queue.items[0]!.outputPath).toBe(firstWrittenPath);
      expect(result.queue.items[1]!.errorMessage).toContain("已变更");
    } finally {
      store.closeAll();
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("renders a real FFmpeg batch with inherited AIGC metadata & merged frame-jump scan, then rerenders on change without replacing old file", async () => {
    const base = mkdtempSync(path.join(tmpdir(), "aivora-batch-real-options-"));
    const store = new ProjectStore(path.join(base, "projects"));
    try {
      const ff = await probeFfmpegStatus();
      expect(ff.available).toBe(true);
      const clip = path.join(base, "source.mp4");
      await runMediaBinary(ff.ffmpegPath!, [
        "-hide_banner",
        "-nostdin",
        "-y",
        "-f",
        "lavfi",
        "-i",
        "color=c=blue:s=320x180:r=30:d=1",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:duration=1",
        "-t",
        "1",
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        clip,
      ]);

      const ws = store.createProject({ name: "真实批量选项", aspectRatio: "16:9" });
      const shot = ws.shots[0]!;
      store.updateShot({ projectId: ws.project.id, shotId: shot.id, durationSec: 1 });
      store.importShotTakeFromPath({
        projectId: ws.project.id,
        shotId: shot.id,
        kind: "video",
        sourceFilePath: clip,
      });

      const second = store.createEpisode(ws.project.id, "second");
      const updated = store.openProject(ws.project.id);
      const scene = updated.scenes.find((item) => item.episodeId === second.id)!;
      const secondShot =
        updated.shots.find((item) => item.episodeId === second.id) ??
        store.createShot({ projectId: ws.project.id, episodeId: second.id, sceneId: scene.id });
      store.updateShot({ projectId: ws.project.id, shotId: secondShot.id, durationSec: 1 });
      store.importShotTakeFromPath({
        projectId: ws.project.id,
        shotId: secondShot.id,
        kind: "video",
        sourceFilePath: clip,
      });

      const savedV1 = saveProjectExportOptions(
        store,
        ws.project.id,
        {
          aigcLabeling: true,
          aigcLabelText: "AI标识",
          autoRoomTone: false,
          encoderPreference: "cpu_only",
        },
        0,
      );

      const input = {
        projects: store,
        projectId: ws.project.id,
        episodeIds: [ws.episodes[0]!.id, second.id],
        outputDir: path.join(base, "out"),
        exportMode: "preview" as const,
        runQc: true,
        mergeAll: true,
      };
      const first = await runOrResumeMultiEpisodeExport(input);
      expect(first.ok, first.message).toBe(true);
      expect(first.queue.optionsRevision).toBe(1);
      expect(first.queue.optionsContentSha256).toBe(savedV1.contentSha256);
      expect(first.mergedFrameJumpCheck?.status).toBe("checked");

      const firstPath = first.queue.items[0]!.outputPath!;
      const probe = await runMediaBinary(ff.ffprobePath!, [
        "-v",
        "error",
        "-show_entries",
        "format_tags=comment",
        "-of",
        "json",
        firstPath,
      ]);
      expect(probe.stdout).toContain("AIGC-Generated");

      const mergedProbe = await runMediaBinary(ff.ffprobePath!, [
        "-v",
        "error",
        "-show_entries",
        "format_tags=comment",
        "-of",
        "json",
        first.mergedOutputPath!,
      ]);
      expect(mergedProbe.stdout).toContain("AIGC-Generated");

      // Change saved options in DB -> resume re-renders both episodes without replacing old file
      saveProjectExportOptions(
        store,
        ws.project.id,
        { ...savedV1.options, aigcLabeling: false },
        savedV1.revision,
      );
      const changed = await runOrResumeMultiEpisodeExport({
        ...input,
        queueId: first.queue.queueId,
      });
      expect(changed.ok, changed.message).toBe(true);
      expect(changed.rerenderedCount).toBe(2);
      expect(changed.queue.optionsRevision).toBe(2);
      expect(changed.queue.items[0]!.outputPath).not.toBe(firstPath);
      expect(
        (
          await runMediaBinary(ff.ffprobePath!, [
            "-v",
            "error",
            "-show_entries",
            "format_tags=comment",
            "-of",
            "json",
            firstPath,
          ])
        ).stdout,
      ).toContain("AIGC-Generated");

      // Verify frame-jump scan failure marks unchecked (NOT passed)
      const failedScan = await scanMultiEpisodeMergedFrameJumps({
        ffmpegPath: ff.ffmpegPath!,
        mediaPath: path.join(base, "missing-nonexistent.mp4"),
        durationSec: 2,
        windows: [{ shotId: "ep1", shotIndex: 1, shotTitle: "Ep1", startSec: 0, endSec: 2 }],
      });
      expect(failedScan.status).toBe("unchecked");
      expect(failedScan.summary).toContain("未检查");
      expect(
        isPassingTechQcReport({
          status: "issues",
          ok: false,
          durationSec: 2,
          integratedLufs: -16,
          truePeakDbtp: -1.5,
          issues: failedScan.issues,
          summary: failedScan.summary,
        }),
      ).toBe(false);
    } finally {
      store.closeAll();
      rmSync(base, { recursive: true, force: true });
    }
  }, 120_000);
});
