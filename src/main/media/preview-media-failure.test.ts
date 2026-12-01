import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PreviewTimelineResult } from "../../shared/preview-timeline";
import { ProjectStore } from "../storage/project-store";
import { exportEpisodeToMp4 } from "./export-pipeline";
import { preflightEpisodeExport } from "./export-preflight";
import { BASE_FFMPEG } from "./ffmpeg-presets";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";
import { getEpisodePreviewTimeline } from "./preview-timeline";
import * as frameProbe from "./video-selection-frame";

const roots: string[] = []; const stores: ProjectStore[] = [];
afterEach(() => { stores.splice(0).forEach((s) => s.closeAll()); roots.splice(0).forEach((r) => rmSync(r, { recursive: true, force: true })); vi.restoreAllMocks(); });

describe("three-shot production preview requests with real media failures", () => {
  it.each(["missing", "corrupt"] as const)("retains healthy windows and formal gates when the middle file is %s", async (failure) => {
    const ff = await probeFfmpegStatus(); expect(ff.available).toBe(true);
    const root = mkdtempSync(path.join(tmpdir(), "aivora-preview-failure-")); roots.push(root);
    const projects = new ProjectStore(path.join(root, "projects")); stores.push(projects);
    const initial = projects.createProject({ name: `three-shot-${failure}`, aspectRatio: "16:9" });
    const projectId = initial.project.id; const episodeId = initial.episodes[0]!.id;
    const shots = [initial.shots[0]!, ...[1, 2].map(() => projects.createShot({ projectId, episodeId, sceneId: initial.scenes[0]!.id }))];
    for (const [index, shot] of shots.entries()) {
      const source = path.join(root, `source-${index}.mp4`);
      await runMediaBinary(ff.ffmpegPath!, [...BASE_FFMPEG, "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=30:duration=1",
        "-f", "lavfi", "-i", `sine=frequency=${330 + index * 220}:sample_rate=48000:duration=1`,
        "-vf", `hue=h=${index * 90}`, "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", source]);
      projects.updateShot({ projectId, shotId: shot.id, title: `测试镜头${index + 1}`, durationSec: 1, trimInSec: 0, trimOutSec: 1, subtitle: "", dialogue: "" });
      projects.importShotTakeFromPath({ projectId, shotId: shot.id, kind: "video", sourceFilePath: source });
    }
    const workspace = projects.openProject(projectId);
    const selectedIds = workspace.shots.map((shot) => shot.selectedVideoTakeId);
    const middleTake = workspace.takes.find((take) => take.id === selectedIds[1])!;
    const middlePath = path.join(workspace.dirPath, middleTake.mediaPath);
    const original = readFileSync(middlePath); const movedPath = path.join(root, "middle-original.mp4");
    const probe = vi.spyOn(frameProbe, "probeLastIncludedVideoTimeSec"); // Observe real calls; no media/probe substitution.
    const request = async () => {
      probe.mockClear();
      let result: PreviewTimelineResult | null = null; let error: string | null = null;
      try { result = await getEpisodePreviewTimeline({ workspace: projects.openProject(projectId), episodeId, ffprobePath: ff.ffprobePath! }); }
      catch (cause) { error = cause instanceof Error ? cause.message : String(cause); }
      const settled = await Promise.allSettled(probe.mock.results.map((r) => r.value));
      return { result, error, probes: probe.mock.calls.map(([args], index) => ({ file: path.basename(args.filePath), outcome: settled[index]!.status,
        error: settled[index]!.status === "rejected" ? String((settled[index] as PromiseRejectedResult).reason) : null })) };
    };
    const normal = await request(); expect(normal.result?.ok).toBe(true);
    if (!normal.result?.ok) return;
    expect(normal.result.timeline.windows).toHaveLength(3); expect(normal.probes).toHaveLength(3);
    expect(normal.result.timeline.totalDurationSec).toBe(3);
    const normalWindows = normal.result.timeline.windows;
    let broken: Awaited<ReturnType<typeof request>>;
    try {
      if (failure === "missing") renameSync(middlePath, movedPath);
      else writeFileSync(middlePath, "not a decodable MP4: synthetic corruption");
      broken = await request();
      expect(projects.openProject(projectId).shots.map((shot) => shot.selectedVideoTakeId)).toEqual(selectedIds);
      const preflight = await preflightEpisodeExport({ workspace, projectDir: workspace.dirPath, episodeId });
      expect(preflight.ok).toBe(false); expect(preflight.blockingIssues.length).toBeGreaterThan(0);
      const outputPath = path.join(root, "blocked-formal.mp4");
      const formal = await exportEpisodeToMp4({ workspace, projectDir: workspace.dirPath, episodeId, outputPath, exportMode: "formal", runQc: false })
        .catch((cause: unknown) => ({ ok: false, message: cause instanceof Error ? cause.message : String(cause), rejected: true }));
      expect(formal.ok).toBe(false); expect(existsSync(outputPath)).toBe(false);
      if (process.env.AIVORA_PREVIEW_EXPECT_EPISODE_FAILURE === "1") {
        expect(broken.result?.ok ?? false).toBe(false); expect(broken.error).toBeTruthy();
        expect(broken.probes).toHaveLength(failure === "missing" ? 1 : 2);
      } else {
        expect(broken.result?.ok, broken.error ?? "request rejected").toBe(true);
        if (!broken.result?.ok) return;
        expect(broken.result.timeline.totalDurationSec).toBe(3);
        expect(broken.result.timeline.windows.map((w) => [w.shotId, w.startSec, w.endSec])).toEqual(normalWindows.map((w) => [w.shotId, w.startSec, w.endSec]));
        expect(broken.result.timeline.windows[0]).toEqual(normalWindows[0]); expect(broken.result.timeline.windows[2]).toEqual(normalWindows[2]);
        expect(broken.result.timeline.windows[1]!.lastIncludedVideoTimeSec).toBeNull();
        expect(broken.result.timeline.windows[1]!.visualIssue).toMatchObject({ kind: failure === "missing" ? "unavailable" : "decode_failed" });
        expect(broken.probes).toHaveLength(failure === "missing" ? 2 : 3);
      }
      if (failure === "corrupt") expect(broken.probes.find((p) => p.file === path.basename(middlePath))?.outcome).toBe("rejected");
      const artifacts = process.env.AIVORA_PREVIEW_FAILURE_EVIDENCE;
      if (artifacts) {
        mkdirSync(artifacts, { recursive: true });
        writeFileSync(path.join(artifacts, `${failure}.json`), JSON.stringify({ failure, normal, broken, preflight, formal, selectedIds }, null, 2));
      }
    } finally {
      if (failure === "missing") renameSync(movedPath, middlePath); else writeFileSync(middlePath, original);
    }
    const restored = await request(); expect(restored.result).toEqual(normal.result); expect(restored.probes).toHaveLength(3);
    expect(projects.openProject(projectId).shots.map((shot) => shot.selectedVideoTakeId)).toEqual(selectedIds);
    const artifacts = process.env.AIVORA_PREVIEW_FAILURE_EVIDENCE;
    if (artifacts) {
      expect(readFileSync(middlePath).equals(original)).toBe(true);
      writeFileSync(path.join(artifacts, `${failure}-restored.json`), JSON.stringify(restored, null, 2));
      projects.closeAll();
      cpSync(root, path.join(artifacts, `${failure}-restored-project`), { recursive: true });
    }
  }, 60_000);
});
