import { prepareFirstFrameCriticalReview, confirmFirstFrameCriticalReview } from "../jobs/first-frame-critical-review";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { computeEpisodeScriptDigest } from "../../shared/script-sync";
import { ProjectStore } from "../storage/project-store";
import {
  commitExternalDropImport,
  exportExternalShotPack,
  parseShotIndexFromFilename,
  scanExternalDropFolder,
} from "./external-pack";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("external web workflow pack export & drop-folder batch import", () => {
  it("rejects stale script before writing a pack and preserves spoken lines in the current compact prompt", () => {
    const base = mkdtempSync(path.join(tmpdir(), "aivora-flow-handoff-"));
    tempDirs.push(base);
    const projects = new ProjectStore(path.join(base, "ws"));
    try {
      const ws = projects.createProject({ name: "河岸对白", aspectRatio: "16:9" });
      const episode = ws.episodes[0]!;
      const shot = ws.shots[0]!;
      const original = "三鬼爷望向河面。";
      const current = { ...ws, episodes: [{ ...episode, scriptText: original, appliedScriptDigest: computeEpisodeScriptDigest(original) }],
        shots: [{ ...shot, visualPrompt: "李七夜沉默，三鬼爷停半拍后开口", speaker: "三鬼爷", dialogue: "你也听见了？", videoPlanMode: "paid_video" as const }] };
      const targetDir = path.join(base, "新外采目录");
      const input = { projectDir: ws.dirPath, episodeId: episode.id, targetDir };
      const stale = { ...current, episodes: [{ ...current.episodes[0]!, scriptText: "少年独自回到山脊。" }] };
      expect(exportExternalShotPack({ ...input, workspace: stale })).toMatchObject({ ok: false, message: expect.stringContaining("重新拆镜") });
      expect(existsSync(targetDir)).toBe(false);

      const pack = exportExternalShotPack({ ...input, workspace: current });
      expect(pack.ok).toBe(true);
      const prompt = readFileSync(path.join(pack.outputDir!, "提示词总表.txt"), "utf8").split("Flow提示词: ").at(-1);
      expect(prompt).toContain("三鬼爷自然开口说原台词「你也听见了？」");
      expect(prompt).not.toContain("在场人物全程闭口");
    } finally {
      projects.closeAll();
    }
  });

  it("parses shot numbers from diverse web-download filenames while leaving random names unmatched", () => {
    expect(parseShotIndexFromFilename("01.mp4")).toBe(1);
    expect(parseShotIndexFromFilename("01_v2.mp4")).toBe(1);
    expect(parseShotIndexFromFilename("镜02_flow.mp4")).toBe(2);
    expect(parseShotIndexFromFilename("镜头 03-晚照.mp4")).toBe(3);
    expect(parseShotIndexFromFilename("shot04_final.mp4")).toBe(4);
    expect(parseShotIndexFromFilename("ep1_05.mp4")).toBe(5);
    expect(parseShotIndexFromFilename("flow_20261124_random.mp4")).toBeNull();
  });

  it("keeps competing Flow returns and an image as candidates until the chosen clip is explicitly adopted", async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "aivora-候选 选版-"));
    tempDirs.push(root);
    const store = new ProjectStore(path.join(root, "作品"));
    try {
      const ws = store.createProject({ name: "同一镜三条回片", aspectRatio: "16:9" });
      const projectId = ws.project.id;
      const episodeId = ws.episodes[0]!.id;
      const shotId = ws.shots[0]!.id;
      store.updateShot({ projectId, shotId, durationSec: 1, trimInSec: 0, trimOutSec: 1 });
      const { ffmpegPath } = await probeFfmpegStatus();
      if (!ffmpegPath) return t.skip("无 FFmpeg，不能合成回片");
      const drop = path.join(root, "本次回片");
      mkdirSync(drop);
      for (const [name, color] of [
        ["原片.mp4", "blue"], ["原图.png", "pink"], ["01_b.mp4", "red"], ["01_c.mp4", "green"], ["01_d.png", "orange"],
      ] as const) {
        const old = name.startsWith("原");
        const kind = name.endsWith(".png") ? "image" : "video";
        const sourceFilePath = path.join(old ? root : drop, name);
        await runMediaBinary(ffmpegPath!, [
          "-v", "error", "-f", "lavfi", "-i", `color=${color}:s=160x90:r=24:d=1`,
          "-threads", "1", ...(kind === "image" ? ["-frames:v", "1"] : ["-c:v", "libx264"]), sourceFilePath,
        ]);
        if (old) store.importShotTakeFromPath({ projectId, shotId, kind, sourceFilePath });
      }
      const before = store.openProject(projectId);
      const scan = scanExternalDropFolder({ workspace: before, episodeId, folderDir: drop });
      const items = scan.items.map(({ filePath, sha256, mediaKind }) => ({
        filePath, shotId, mediaKind, expectedSha256: sha256,
      }));
      const res = await commitExternalDropImport(store, { projectId, episodeId, items, overwriteSelectedVideo: true });
      expect(res.importedCount).toBe(3);
      const after = store.openProject(projectId);
      expect(after.shots[0]).toEqual(before.shots[0]);
      expect(res.message).toContain("候选");
      const candidates = after.takes.filter((t) => items.some((i) => i.expectedSha256 === t.mediaSha256));
      expect(candidates).toHaveLength(3);
      expect(candidates.every((t) => !t.isSelected)).toBe(true);
      const chosen = candidates.find((t) => t.kind === "video")!;
      const adopted = store.selectTake({ projectId, shotId, takeId: chosen.id, kind: "video" });
      expect(adopted.shots[0]).toMatchObject({
        selectedVideoTakeId: chosen.id,
        selectedImageTakeId: before.shots[0]!.selectedImageTakeId,
      });
    } finally {
      store.closeAll();
    }
  }, 30_000);

  it("exports Chinese prompt pack + real raster first frames only, scans drop folder, deduplicates SHA-256, and imports safely", async () => {
    const base = mkdtempSync(path.join(tmpdir(), "aivora-extpack-"));
    tempDirs.push(base);
    const ff = await probeFfmpegStatus();
    expect(ff.available).toBe(true);

    const projects = new ProjectStore(path.join(base, "ws"));
    const demo = projects.openDemoProject();
    const epId = demo.episodes[0]!.id;
    const epShots = demo.shots.filter((s) => s.episodeId === epId).sort((a, b) => a.orderIndex - b.orderIndex);

    // Give Shot 1 a real PNG first frame, leave Shot 2 & 3 with default SVG placeholders
    const tinyPng = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );
    const framePng = path.join(base, "shot1.png");
    writeFileSync(framePng, tinyPng);
    projects.importShotTakeFromPath({
      projectId: demo.project.id,
      shotId: epShots[0]!.id,
      kind: "image",
      sourceFilePath: framePng,
    });

    // Give Shot 2 an existing selected video take so we can verify overwriteSelectedVideo=false protects it
    const existingVid = path.join(base, "existing_shot2.mp4");
    await runMediaBinary(ff.ffmpegPath!, [
      "-hide_banner", "-nostdin", "-y",
      "-f", "lavfi", "-i", "color=c=0x111111:s=320x180:r=24:d=1",
      "-t", "1", "-c:v", "libx264", "-pix_fmt", "yuv420p", existingVid,
    ]);
    projects.importShotTakeFromPath({
      projectId: demo.project.id,
      shotId: epShots[1]!.id,
      kind: "video",
      sourceFilePath: existingVid,
    });
    // Placeholders cannot satisfy a required visual check. Verify the stop,
    // then supply real frames only for the flagged shots.
    let realFrames = 1;
    for (const shot of epShots) {
      const id = demo.project.id;
      const initial = prepareFirstFrameCriticalReview(projects, id, shot.id);
      if (!initial.conditions.length) continue;
      if (!initial.ok) {
        expect(exportExternalShotPack({ workspace: projects.openProject(id), projectDir: demo.dirPath,
          episodeId: epId, targetDir: base }).message).toContain("待核");
        projects.importShotTakeFromPath({ projectId: id, shotId: shot.id, kind: "image", sourceFilePath: framePng });
        realFrames++;
      }
      const preview = prepareFirstFrameCriticalReview(projects, id, shot.id);
      expect(confirmFirstFrameCriticalReview(projects, id, shot.id, preview.conditions, preview.digest!).ok).toBe(true);
    }
    expect(realFrames).toBeLessThan(epShots.length);
    const wsBefore = projects.openProject(demo.project.id);
    const shot2OrigVideoTakeId = wsBefore.shots.find((s) => s.id === epShots[1]!.id)!.selectedVideoTakeId!;

    // 1. Export external pack
    const exportTarget = path.join(base, "导出目录");
    mkdirSync(exportTarget, { recursive: true });
    const exported = exportExternalShotPack({
      workspace: wsBefore,
      projectDir: wsBefore.dirPath,
      episodeId: epId,
      targetDir: exportTarget,
    });
    expect(exported.ok, exported.message).toBe(true);
    expect(exported.exportedShotsCount).toBe(epShots.length);
    expect(exported.copiedFirstFramesCount).toBe(realFrames);
    expect(exported.missingFirstFramesCount).toBe(epShots.length - realFrames);
    expect(existsSync(path.join(exported.outputDir!, "提示词总表.md"))).toBe(true);
    expect(existsSync(path.join(exported.outputDir!, "提示词总表.txt"))).toBe(true);
    expect(readFileSync(path.join(exported.outputDir!, "提示词总表.md"), "utf8")).toContain("镜 01");

    // 2. Populate drop folder with matched videos, unmatched random video, duplicate video, and .crdownload temp file
    const dropDir = path.join(exported.outputDir!, "回流放入这里");
    const vid1 = path.join(dropDir, "01_flow.mp4");
    const vid2 = path.join(dropDir, "镜02_v2.mp4");
    const vidRand = path.join(dropDir, "flow_random_clip.mp4");
    const dupVid = path.join(dropDir, "02_duplicate.mp4");
    const tempFile = path.join(dropDir, "03.mp4.crdownload");

    await runMediaBinary(ff.ffmpegPath!, [
      "-hide_banner", "-nostdin", "-y",
      "-f", "lavfi", "-i", "color=c=0xaa2222:s=320x180:r=24:d=1",
      "-t", "1", "-c:v", "libx264", "-pix_fmt", "yuv420p", vid1,
    ]);
    await runMediaBinary(ff.ffmpegPath!, [
      "-hide_banner", "-nostdin", "-y",
      "-f", "lavfi", "-i", "color=c=0x22aa22:s=320x180:r=24:d=1",
      "-t", "1", "-c:v", "libx264", "-pix_fmt", "yuv420p", vid2,
    ]);
    await runMediaBinary(ff.ffmpegPath!, [
      "-hide_banner", "-nostdin", "-y",
      "-f", "lavfi", "-i", "color=c=0x2222aa:s=320x180:r=24:d=1",
      "-t", "1", "-c:v", "libx264", "-pix_fmt", "yuv420p", vidRand,
    ]);
    writeFileSync(dupVid, readFileSync(existingVid));
    writeFileSync(tempFile, Buffer.from("partial-download"));

    const scan = scanExternalDropFolder({
      workspace: wsBefore,
      episodeId: epId,
      folderDir: dropDir,
    });
    expect(scan.ok).toBe(true);
    expect(scan.ignoredTempCount).toBe(1);
    expect(scan.duplicateCount).toBe(1);
    expect(scan.matchedCount).toBe(2);
    expect(scan.unmatchedCount).toBe(1);

    // 3. Commit batch import (including manual binding of random file to Shot 3) with scan-confirmed expectedSha256
    const shaByPath = new Map(scan.items.map((i) => [i.filePath, i.sha256]));
    const commit = await commitExternalDropImport(projects, {
      projectId: demo.project.id,
      episodeId: epId,
      overwriteSelectedVideo: false,
      items: [
        { filePath: vid1, shotId: epShots[0]!.id, mediaKind: "video", expectedSha256: shaByPath.get(vid1)! },
        { filePath: vid2, shotId: epShots[1]!.id, mediaKind: "video", expectedSha256: shaByPath.get(vid2)! },
        { filePath: vidRand, shotId: epShots[2]!.id, mediaKind: "video", expectedSha256: shaByPath.get(vidRand)! },
      ],
    });
    expect(commit.ok).toBe(true);
    expect(commit.importedCount).toBe(3);

    const wsAfter = commit.workspace!;
    // F04: external drop回片 always creates candidate takes without overwriting or auto-selecting
    const s1 = wsAfter.shots.find((s) => s.id === epShots[0]!.id)!;
    const s2 = wsAfter.shots.find((s) => s.id === epShots[1]!.id)!;
    const s3 = wsAfter.shots.find((s) => s.id === epShots[2]!.id)!;
    expect(s1.selectedVideoTakeId).toBeNull();
    expect(s3.selectedVideoTakeId).toBeNull();
    // Shot 2 already had a selected video -> new version added as candidate, original selection preserved!
    expect(s2.selectedVideoTakeId).toBe(shot2OrigVideoTakeId);
    expect(wsAfter.takes.filter((t) => t.shotId === s1.id && t.kind === "video")).toHaveLength(1);
    expect(wsAfter.takes.filter((t) => t.shotId === s2.id && t.kind === "video")).toHaveLength(2);
    expect(wsAfter.takes.filter((t) => t.shotId === s3.id && t.kind === "video")).toHaveLength(1);
    // ffprobe populated durationSec on imported candidate video
    const s1Cand = wsAfter.takes.find((t) => t.shotId === s1.id && t.kind === "video");
    expect(s1Cand?.isSelected).toBe(false);
    expect(s1Cand?.durationSec).toBeGreaterThanOrEqual(0.8);

    // Re-running scan now flags all 4 videos as duplicates!
    const rescan = scanExternalDropFolder({ workspace: wsAfter, episodeId: epId, folderDir: dropDir });
    expect(rescan.duplicateCount).toBe(4);
    expect(rescan.matchedCount).toBe(0);

    // 4. Audit #5 TOCTOU regression: user confirms file A -> path is swapped to file B before commit -> MUST REJECT B!
    const swapPath = path.join(dropDir, "04_swap.mp4");
    await runMediaBinary(ff.ffmpegPath!, [
      "-hide_banner", "-nostdin", "-y",
      "-f", "lavfi", "-i", "color=c=0x55aa55:s=320x180:r=24:d=1",
      "-t", "1", "-c:v", "libx264", "-pix_fmt", "yuv420p", swapPath,
    ]);
    const scanA = scanExternalDropFolder({ workspace: wsAfter, episodeId: epId, folderDir: dropDir });
    const itemA = scanA.items.find((i) => i.filePath === swapPath)!;
    expect(itemA.sha256).toMatch(/^[a-f0-9]{64}$/);

    // Swap file A at the same path with completely different video B!
    await runMediaBinary(ff.ffmpegPath!, [
      "-hide_banner", "-nostdin", "-y",
      "-f", "lavfi", "-i", "color=c=0xee4499:s=320x180:r=24:d=1",
      "-t", "1", "-c:v", "libx264", "-pix_fmt", "yuv420p", swapPath,
    ]);
    const takesBeforeSwap = projects.openProject(demo.project.id).takes.length;
    const swapCommit = await commitExternalDropImport(projects, {
      projectId: demo.project.id,
      episodeId: epId,
      overwriteSelectedVideo: false,
      items: [{ filePath: swapPath, shotId: epShots[0]!.id, mediaKind: "video", expectedSha256: itemA.sha256 }],
    });
    expect(swapCommit.ok).toBe(false);
    expect(swapCommit.importedCount).toBe(0);
    expect(swapCommit.rejectedCount).toBe(1);
    expect(swapCommit.message).toContain("内容已变更");
    expect(projects.openProject(demo.project.id).takes.length).toBe(takesBeforeSwap);

    // 5. Provenance reorder guard wired into scanExternalDropFolder: reorder shots -> old 01.mp4 routes to manual_review!
    const reversedIds = [...epShots].reverse().map((s) => s.id);
    projects.withProjectDb(demo.project.id, (db) => {
      reversedIds.forEach((sid, idx) => {
        db.run(`UPDATE shots SET order_index = ? WHERE id = ?`, idx, sid);
      });
    });
    const reorderedWs = projects.openProject(demo.project.id);
    const old01 = path.join(dropDir, "01_reordered_old.mp4");
    await runMediaBinary(ff.ffmpegPath!, [
      "-hide_banner", "-nostdin", "-y",
      "-f", "lavfi", "-i", "color=c=0x8899aa:s=320x180:r=24:d=1",
      "-t", "1", "-c:v", "libx264", "-pix_fmt", "yuv420p", old01,
    ]);
    const reorderedScan = scanExternalDropFolder({ workspace: reorderedWs, episodeId: epId, folderDir: dropDir });
    const reorderedItem = reorderedScan.items.find((i) => i.filePath === old01)!;
    expect(reorderedItem.matchedShotId).toBeNull();
    expect(reorderedItem.provenanceStatus).toBe("manual_review");

    projects.closeAll();
  });
});
