import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { recordSuccessfulTakeInDb } from "../jobs/job-persistence";
import { sha256FileSyncChunked } from "../storage/cas-file";
import { ProjectStore } from "../storage/project-store";
import { exportJianyingDraftBundle } from "./jianying-exporter";
import {
  applyJianyingDraftDiff,
  exportFcpxmlSrtFallback,
  inspectJianyingDraftDiff,
} from "./jianying-roundtrip";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function setupTwoShotProject() {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-jy-rt-"));
  tempDirs.push(root);
  const store = new ProjectStore(path.join(root, "projects"));
  const ws0 = store.createProject({ name: "剪映双轨回流测试", aspectRatio: "9:16" });
  const projectId = ws0.project.id;
  const projDir = store.resolveProjectDir(projectId)!;
  mkdirSync(path.join(projDir, "assets"), { recursive: true });
  writeFileSync(path.join(projDir, "assets", "v1.mp4"), Buffer.from("mp4-1"));
  writeFileSync(path.join(projDir, "assets", "v2.mp4"), Buffer.from("mp4-2"));
  writeFileSync(path.join(projDir, "assets", "sp1.mp3"), Buffer.from("sp-1"));

  const ep = ws0.episodes[0]!;
  const sc = ws0.scenes[0]!;
  const s2 = store.createShot({ projectId, episodeId: ep.id, sceneId: sc.id });
  const s1 = ws0.shots[0]!;

  const t1 = recordSuccessfulTakeInDb(store, {
    projectId,
    shotId: s1.id,
    kind: "video",
    media: {
      mediaPath: "assets/v1.mp4",
      mediaSha256: sha256FileSyncChunked(path.join(projDir, "assets", "v1.mp4")),
    },
    promptSnapshot: "p1",
    providerInfo: "Seedance",
    durationSec: 4,
  });
  store.selectTake({ projectId, shotId: s1.id, takeId: t1.takeId, kind: "video" });

  recordSuccessfulTakeInDb(store, {
    projectId,
    shotId: s1.id,
    kind: "speech",
    media: { mediaPath: "assets/sp1.mp3", mediaSha256: "sha_sp1" },
    promptSnapshot: "快走！",
    providerInfo: "TTS",
    durationSec: 1.8,
  });

  store.updateShot({
    projectId,
    shotId: s1.id,
    durationSec: 4,
    trimInSec: 0,
    trimOutSec: 4,
    dialogue: "快走！",
    subtitle: "快走！",
    speaker: "林晚",
    speakerStatus: "confirmed",
  });

  const t2 = recordSuccessfulTakeInDb(store, {
    projectId,
    shotId: s2.id,
    kind: "video",
    media: {
      mediaPath: "assets/v2.mp4",
      mediaSha256: sha256FileSyncChunked(path.join(projDir, "assets", "v2.mp4")),
    },
    promptSnapshot: "p2",
    providerInfo: "Seedance",
    durationSec: 3,
  });
  store.selectTake({ projectId, shotId: s2.id, takeId: t2.takeId, kind: "video" });
  store.updateShot({
    projectId,
    shotId: s2.id,
    durationSec: 3,
    trimInSec: 0,
    trimOutSec: 3,
    dialogue: "门已经关了。",
    subtitle: "门已经关了。",
    speaker: "林晚",
    speakerStatus: "confirmed",
  });

  return { root, store, projectId, projDir, episodeId: ep.id, s1Id: s1.id, s2Id: s2.id };
}

describe("Compliant Jianying dual-path roundtrip (plaintext <=5.9 diff/apply + >=6.0 zero-decryption FCPXML+SRT fallback)", () => {
  it("inspects <=5.9 plaintext draft 3-way diff (timing, text, added, deleted, reordered) and safely applies timing & subtitles in a transaction", () => {
    const { root, store, projectId, projDir, episodeId, s1Id, s2Id } = setupTwoShotProject();
    try {
      const draftDir = path.join(root, "jy_v5_draft");
      const exported = exportJianyingDraftBundle({
        workspace: store.openProject(projectId),
        episodeId,
        outputDir: draftDir,
      });
      expect(exported.ok).toBe(true);

      // Mutate plaintext draft_content.json as if edited in Jianying <= 5.9
      const rawDraft = JSON.parse(readFileSync(exported.draftContentPath, "utf8")) as {
        materials: { texts: Array<{ id: string; content: string }> };
        tracks: Array<{ id: string; type: string; segments: Array<Record<string, unknown>> }>;
      };
      const videoTrack = rawDraft.tracks.find((t) => t.type === "video")!;
      const textTrack = rawDraft.tracks.find((t) => t.type === "text")!;

      // Adjust shot 1 timing (4s -> 5.5s, trimIn 0.5s) and add an extra unmapped clip
      videoTrack.segments[0]!.target_timerange = { start: 0, duration: 5_500_000 };
      videoTrack.segments[0]!.source_timerange = { start: 500_000, duration: 5_500_000 };
      videoTrack.segments[1]!.target_timerange = { start: 5_500_000, duration: 3_000_000 };
      videoTrack.segments.push({
        id: "seg_added_extra",
        material_id: "mat_unknown",
        target_timerange: { start: 8_500_000, duration: 1_500_000 },
      });

      // Edit shot 1 subtitle text
      const txtSeg0 = textTrack.segments[0]!;
      const mat0 = rawDraft.materials.texts.find((m) => m.id === txtSeg0.material_id)!;
      mat0.content = JSON.stringify({ text: "快上船，风浪大了！" });
      txtSeg0.target_timerange = { start: 0, duration: 5_500_000 };

      writeFileSync(exported.draftContentPath, JSON.stringify(rawDraft, null, 2), "utf8");

      const inspected = store.withProjectDb(projectId, (db) =>
        inspectJianyingDraftDiff({ db, projectDir: projDir, projectId, episodeId, draftDir }),
      );
      expect(inspected.ok).toBe(true);
      expect(inspected.versionKind).toBe("plaintext_v5_or_earlier");
      expect(inspected.encryptedDetected).toBe(false);
      expect(inspected.fallbackSuggested).toBeNull();
      expect(inspected.matchedShots).toBe(2);
      expect(inspected.unmatchedSegments).toBe(1);
      expect(inspected.diffSummary.timingChangedCount).toBeGreaterThanOrEqual(2);
      expect(inspected.diffSummary.textChangedCount).toBe(1);
      expect(inspected.diffSummary.addedCount).toBe(1);

      // Verify stale expectedRevision rejection
      const staleRes = store.withProjectDb(projectId, (db) =>
        applyJianyingDraftDiff({
          db,
          projectDir: projDir,
          input: { projectId, episodeId, draftDir, expectedRevision: "stale_rev" },
        }),
      );
      expect(staleRes.ok).toBe(false);

      // Apply with valid revision
      const applied = store.withProjectDb(projectId, (db) =>
        applyJianyingDraftDiff({
          db,
          projectDir: projDir,
          input: {
            projectId,
            episodeId,
            draftDir,
            expectedRevision: inspected.timelineRevision,
          },
        }),
      );
      expect(applied.ok).toBe(true);
      expect(applied.updatedShotCount).toBe(1);
      expect(applied.updatedSubtitleCount).toBe(1);
      expect(applied.encryptedDetected).toBe(false);

      const reloaded = store.openProject(projectId);
      const updatedS1 = reloaded.shots.find((s) => s.id === s1Id)!;
      expect(updatedS1.durationSec).toBe(5.5);
      expect(updatedS1.trimInSec).toBe(0.5);
      expect(updatedS1.trimOutSec).toBe(6);
      expect(updatedS1.subtitle).toBe("快上船，风浪大了！");

      // Also verify reordered + deleted detection
      const reorderDraftDir = path.join(root, "jy_v5_reorder");
      mkdirSync(reorderDraftDir, { recursive: true });
      writeFileSync(
        path.join(reorderDraftDir, "draft_content.json"),
        JSON.stringify({
          tracks: [
            {
              id: "trk_video",
              type: "video",
              segments: [
                { id: "seg_b", aivora_shot_id: s2Id, target_timerange: { start: 0, duration: 3_000_000 } },
                { id: "seg_a", aivora_shot_id: s1Id, target_timerange: { start: 3_000_000, duration: 5_500_000 } },
              ],
            },
            { id: "trk_text", type: "text", segments: [] },
          ],
          materials: { videos: [], texts: [] },
        }),
      );
      const reordered = store.withProjectDb(projectId, (db) =>
        inspectJianyingDraftDiff({
          db,
          projectDir: projDir,
          projectId,
          episodeId,
          draftDir: reorderDraftDir,
        }),
      );
      expect(reordered.ok).toBe(true);
      expect(reordered.diffSummary.reorderedCount).toBe(2);
      expect(reordered.diffSummary.deletedCount).toBe(2); // both shot text tracks deleted
    } finally {
      store.closeAll();
    }
  });

  it("blocks >=6.0 encrypted/binary/Base64 Jianying drafts without decryption and exports compliant FCPXML+SRT fallback", () => {
    const { root, store, projectId, projDir, episodeId } = setupTwoShotProject();
    try {
      // Case A: Base64 / ciphertext payload in draft_content.json
      const encBase64Dir = path.join(root, "jy_v6_base64");
      mkdirSync(encBase64Dir, { recursive: true });
      writeFileSync(
        path.join(encBase64Dir, "draft_content.json"),
        "U2FsdGVkX1+encryptedJianyingV6PayloadDoNotDecrypt==",
        "utf8",
      );
      writeFileSync(
        path.join(encBase64Dir, "draft_meta_info.json"),
        JSON.stringify({ draft_app_version: "6.2.0", is_encrypted: true }),
        "utf8",
      );

      const inspectBase64 = store.withProjectDb(projectId, (db) =>
        inspectJianyingDraftDiff({
          db,
          projectDir: projDir,
          projectId,
          episodeId,
          draftDir: encBase64Dir,
        }),
      );
      expect(inspectBase64.ok).toBe(false);
      expect(inspectBase64.versionKind).toBe("encrypted_v6_or_later");
      expect(inspectBase64.encryptedDetected).toBe(true);
      expect(inspectBase64.fallbackSuggested).toBe("fcpxml_srt");
      expect(inspectBase64.message).toContain("加密草稿");

      // Case B: Binary header bytes
      const encBinDir = path.join(root, "jy_v6_bin");
      mkdirSync(encBinDir, { recursive: true });
      writeFileSync(
        path.join(encBinDir, "draft_content.json"),
        Buffer.from([0x4a, 0x59, 0x00, 0x06, 0xde, 0xad, 0xbe, 0xef]),
      );
      const inspectBin = store.withProjectDb(projectId, (db) =>
        inspectJianyingDraftDiff({
          db,
          projectDir: projDir,
          projectId,
          episodeId,
          draftDir: encBinDir,
        }),
      );
      expect(inspectBin.ok).toBe(false);
      expect(inspectBin.encryptedDetected).toBe(true);
      expect(inspectBin.fallbackSuggested).toBe("fcpxml_srt");

      // Applying an encrypted draft MUST be blocked cleanly
      const applyBlocked = store.withProjectDb(projectId, (db) =>
        applyJianyingDraftDiff({
          db,
          projectDir: projDir,
          input: { projectId, episodeId, draftDir: encBase64Dir },
        }),
      );
      expect(applyBlocked.ok).toBe(false);
      expect(applyBlocked.encryptedDetected).toBe(true);
      expect(applyBlocked.fallbackUsed).toBe("fcpxml_srt");
      expect(applyBlocked.updatedShotCount).toBe(0);

      // Compliant FCPXML + SRT fallback export
      const fallbackOut = path.join(root, "fcpxml_fallback");
      const fallbackRes = store.withProjectDb(projectId, (db) =>
        exportFcpxmlSrtFallback({
          db,
          projectDir: projDir,
          input: { projectId, episodeId, outputDir: fallbackOut, clip: { startMs: 1000, endMs: 4000 } },
        }),
      );
      expect(fallbackRes.ok).toBe(true);
      expect(fallbackRes.fcpxmlPath && existsSync(fallbackRes.fcpxmlPath)).toBe(true);
      expect(fallbackRes.srtPath && existsSync(fallbackRes.srtPath)).toBe(true);

      const fcpxml = readFileSync(fallbackRes.fcpxmlPath!, "utf8");
      expect(fcpxml).toContain('<fcpxml version="1.10">');
      expect(fcpxml).toContain('width="1080" height="1920"');
      expect(fcpxml).toContain("<asset-clip");

      const local = readFileSync(fallbackRes.clipSrtPath!, "utf8");
      expect(local).toContain("00:00:00,000 --> 00:00:03,000");
      expect(local).not.toContain("门已经关了。");
      const srt = readFileSync(fallbackRes.srtPath!, "utf8");
      expect(srt).toContain("00:00:00,000 --> 00:00:04,000");
      expect(srt).toContain("快走！");
      expect(srt).toContain("门已经关了。");
    } finally {
      store.closeAll();
    }
  });
});
