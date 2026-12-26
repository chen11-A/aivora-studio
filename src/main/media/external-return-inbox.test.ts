import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ProjectStore } from "../storage/project-store";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";
import { AUDIO_ENC, BASE_FFMPEG, VIDEO_ENC } from "./ffmpeg-presets";
import {
  deleteCandidateTakeInProject,
  ExternalReturnInboxManager,
  updateTakeMetaInProject,
} from "./external-return-inbox";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("M6 ExternalReturnInboxManager real FFmpeg dHash auto-matching & F04 candidate safety", () => {
  it("rejects mismatched or missing episode without consuming the item and commits concurrent claims only once", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "aivora-inbox-change-")); tempDirs.push(root);
    const projects = new ProjectStore(path.join(root, "projects")), inbox = new ExternalReturnInboxManager();
    try {
      const ws = projects.createProject({ name: "回流", aspectRatio: "16:9" });
      const file = path.join(root, "image.png"), original = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
      writeFileSync(file, original);
      const id = inbox.enqueueDetectedDownload({ filePath: file, fileName: "image.png", sizeBytes: original.length, mediaKind: "image", sha256: createHash("sha256").update(original).digest("hex"), detectedAt: new Date().toISOString() }, ws.project.id);
      const projectId = ws.project.id, first = ws.shots[0]!;
      const ep = projects.createEpisode(projectId);
      const scene = projects.openProject(projectId).scenes.find(s => s.episodeId === ep.id)!;
      const second = projects.createShot({ projectId, episodeId: ep.id, sceneId: scene.id });
      const key = { projects, projectId, episodeId: ep.id, shotId: first.id, itemId: id };
      for (const adoptImmediately of [true, false]) {
        expect((await inbox.assignItemToShot({ ...key, adoptImmediately })).ok).toBe(false);
      }
      expect((await inbox.assignItemToShot({ ...key, episodeId: "" })).ok).toBe(false);
      expect(inbox.size()).toBe(1);
      const other = projects.createProject({ name: "另一部", aspectRatio: "16:9" });
      expect((await inbox.assignItemToShot({ ...key, projectId: other.project.id, episodeId: other.episodes[0]!.id,
        shotId: other.shots[0]!.id, adoptImmediately: true })).ok).toBe(false);
      expect(inbox.size()).toBe(1);
      const before = projects.openProject(projectId);
      expect(before.takes).toEqual(ws.takes);
      const candidate = await inbox.assignItemToShot({ ...key, shotId: second.id });
      expect(candidate.ok, candidate.message).toBe(true);
      expect(candidate.workspace!.shots.find(s => s.id === second.id)!.selectedImageTakeId).toBe(second.selectedImageTakeId);
      const event = { filePath: file, fileName: "01.png", mediaKind: "image" as const, sizeBytes: original.length,
        sha256: createHash("sha256").update(original).digest("hex"), detectedAt: new Date().toISOString() };
      const again = inbox.enqueueDetectedDownload(event);
      expect(inbox.enqueueDetectedDownload(event)).toBe(again);
      const adopt = () => inbox.assignItemToShot({ ...key, shotId: second.id, itemId: again, adoptImmediately: true });
      const results = await Promise.all([adopt(), adopt()]);
      expect(results.filter(r => r.ok)).toHaveLength(1);
      projects.closeAll();
      const after = projects.openProject(projectId);
      expect(after.shots.find(s => s.id === first.id)).toEqual(first);
      expect(after.takes.filter(t => t.shotId === first.id)).toEqual(before.takes.filter(t => t.shotId === first.id));
      expect(after.shots.find(s => s.id === second.id)!.selectedImageTakeId).toBe(results.find(r => r.ok)!.takeId);
    } finally { projects.closeAll(); }
  });

  it("检测后文件变化则拒绝归入并保留收件箱条目", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "aivora-inbox-change-")); tempDirs.push(root);
    const projects = new ProjectStore(path.join(root, "projects")), inbox = new ExternalReturnInboxManager();
    try {
      const ws = projects.createProject({ name: "回流", aspectRatio: "16:9" });
      const file = path.join(root, "image.png"), original = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
      writeFileSync(file, original);
      const id = inbox.enqueueDetectedDownload({ filePath: file, fileName: "image.png", sizeBytes: original.length, mediaKind: "image", sha256: createHash("sha256").update(original).digest("hex"), detectedAt: new Date().toISOString() });
      writeFileSync(file, "changed");
      const result = await inbox.assignItemToShot({ projects, projectId: ws.project.id, episodeId: ws.shots[0]!.episodeId, shotId: ws.shots[0]!.id, itemId: id, adoptImmediately: false });
      expect(result.ok).toBe(false); expect(result.message).toContain("变化"); expect(inbox.size()).toBe(1);
      expect(projects.openProject(ws.project.id).takes).toEqual(ws.takes);
    } finally { projects.closeAll(); }
  });
  it("matches a randomly named downloaded MP4 to the exact shot whose first-frame dHash matches, and preserves F04 selection on candidate import", async () => {
    const ff = await probeFfmpegStatus();
    expect(ff.available && ff.ffmpegPath).toBeTruthy();

    const root = mkdtempSync(path.join(tmpdir(), "aivora-m6-inbox-"));
    tempDirs.push(root);
    const projects = new ProjectStore(path.join(root, "projects"));
    const inbox = new ExternalReturnInboxManager();

    try {
      const ws0 = projects.createProject({ name: "外采收件箱dHash", aspectRatio: "16:9", stylePreset: "电影感" });
      const projectId = ws0.project.id;
      const ep = ws0.episodes[0]!;
      const scene = ws0.scenes[0]!;
      const s1 = ws0.shots[0]!;
      const s2 = projects.createShot({ projectId, episodeId: ep.id, sceneId: scene.id });

      // Generate two visually distinct patterned PNG anchors (vertical gradient vs checkerboard/testsrc)
      const s1Png = path.join(root, "anchor_s1.png");
      const s2Png = path.join(root, "anchor_s2.png");
      await runMediaBinary(ff.ffmpegPath!, [
        ...BASE_FFMPEG,
        "-f",
        "lavfi",
        "-i",
        "gradients=s=320x180:c0=black:c1=white:x0=0:y0=90:x1=320:y1=90:d=0.1",
        "-frames:v",
        "1",
        s1Png,
      ]);
      await runMediaBinary(ff.ffmpegPath!, [
        ...BASE_FFMPEG,
        "-f",
        "lavfi",
        "-i",
        "testsrc=size=320x180:rate=10:duration=0.2",
        "-frames:v",
        "1",
        s2Png,
      ]);

      projects.importShotTakeFromPath({ projectId, shotId: s1.id, kind: "image", sourceFilePath: s1Png });
      projects.importShotTakeFromPath({ projectId, shotId: s2.id, kind: "image", sourceFilePath: s2Png });

      // Simulate Google Flow downloading a randomly named MP4 derived from Shot 2's first frame!
      const flowMp4 = path.join(root, "flow_uuid_98a7bc.mp4");
      await runMediaBinary(ff.ffmpegPath!, [
        ...BASE_FFMPEG,
        "-loop",
        "1",
        "-i",
        s2Png,
        "-f",
        "lavfi",
        "-i",
        "anullsrc=r=48000:cl=stereo:d=1.5",
        "-t",
        "1.5",
        ...VIDEO_ENC,
        ...AUDIO_ENC,
        flowMp4,
      ]);

      // Pre-populate Shot 2 with an existing adopted video take to verify F04 preservation
      const oldMp4 = path.join(root, "existing_s2.mp4");
      await runMediaBinary(ff.ffmpegPath!, [
        ...BASE_FFMPEG,
        "-f",
        "lavfi",
        "-i",
        "color=c=navy:s=320x180:r=24:d=1.0",
        "-f",
        "lavfi",
        "-i",
        "anullsrc=r=48000:cl=stereo:d=1.0",
        ...VIDEO_ENC,
        ...AUDIO_ENC,
        oldMp4,
      ]);
      const wsBefore = projects.importShotTakeFromPath({
        projectId,
        shotId: s2.id,
        kind: "video",
        sourceFilePath: oldMp4,
      });
      const prevAdoptedId = wsBefore.shots.find((s) => s.id === s2.id)!.selectedVideoTakeId!;

      const itemId = inbox.enqueueDetectedDownload({
        filePath: flowMp4,
        fileName: "flow_uuid_98a7bc.mp4",
        sizeBytes: 12000,
        mediaKind: "video",
        sha256: createHash("sha256").update(readFileSync(flowMp4)).digest("hex"),
        detectedAt: new Date().toISOString(),
      });

      const listed = await inbox.listWithRecommendations({
        workspace: projects.openProject(projectId),
        episodeId: ep.id,
        watchEnabled: true,
        watchFolderDir: root,
      });
      expect(listed.items).toHaveLength(1);
      expect(listed.items[0]!.recommendedShotId).toBe(s2.id);
      expect(listed.items[0]!.matchReason).toBe("dhash");
      expect(listed.items[0]!.similarityPct!).toBeGreaterThanOrEqual(90);
      expect(listed.items[0]!.thumbnailDataUrl).toMatch(/^data:image\/jpeg;base64,/);

      const tooShort = await inbox.assignItemToShot({
        projects, projectId, episodeId: ep.id, itemId, shotId: s2.id, adoptImmediately: true,
      });
      expect(tooShort.ok).toBe(false);
      expect(tooShort.message).toContain("出点");
      expect(inbox.size()).toBe(1);
      expect(projects.openProject(projectId).takes).toEqual(wsBefore.takes);

      // Assign as candidate (adoptImmediately: false) -> MUST NOT overwrite prevAdoptedId!
      const assigned = await inbox.assignItemToShot({
        projects,
        projectId,
        itemId,
        shotId: s2.id,
        episodeId: ep.id,
        adoptImmediately: false,
      });
      expect(assigned.ok).toBe(true);
      const s2After = assigned.workspace!.shots.find((s) => s.id === s2.id)!;
      expect(s2After.selectedVideoTakeId).toBe(prevAdoptedId);

      // Verify updateTakeMeta & deleteCandidateTake guardrails
      const metaRes = updateTakeMetaInProject(projects, {
        projectId,
        takeId: assigned.takeId!,
        favorite: true,
        rating: 5,
      });
      expect(metaRes.ok).toBe(true);
      expect(metaRes.workspace!.takes.find((t) => t.id === assigned.takeId)!.favorite).toBe(true);

      // Active selected take CANNOT be deleted
      const blockedDel = deleteCandidateTakeInProject(projects, {
        projectId,
        shotId: s2.id,
        takeId: prevAdoptedId,
      });
      expect(blockedDel.ok).toBe(false);

      // Non-selected candidate take CAN be deleted cleanly
      const okDel = deleteCandidateTakeInProject(projects, {
        projectId,
        shotId: s2.id,
        takeId: assigned.takeId!,
      });
      expect(okDel.ok).toBe(true);
      expect(okDel.workspace!.takes.some((t) => t.id === assigned.takeId)).toBe(false);
    } finally {
      projects.closeAll();
    }
  }, 30_000);
});
