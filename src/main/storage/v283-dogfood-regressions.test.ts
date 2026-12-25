import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { evaluateEpisodeExportReadiness } from "../../shared/media-selection";
import { episodeSubtitleCutDigest } from "../../shared/episode-subtitle-track";
import { renumberShotTitleOrdinal } from "../../shared/shot-title-ordinal";
import { ProjectStore } from "./project-store";
import {
  duplicateShotInDb,
  reorderEpisodeShotsInDb,
  splitShotAtTimeInDb,
  unsplitShotInDb,
} from "./shot-timeline-ops";

const tempDirs: string[] = [];

function createTempStore() {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-v283-dogfood-"));
  tempDirs.push(root);
  const store = new ProjectStore(path.join(root, "workspace"));
  return { root, store };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("v2.8.3 real-user dogfood regressions", () => {
  it("renumberShotTitleOrdinal updates auto-generated 镜 XX prefixes while preserving custom titles verbatim", () => {
    expect(renumberShotTitleOrdinal("镜 01 · 雨后书店外景", 2)).toBe("镜 02 · 雨后书店外景");
    expect(renumberShotTitleOrdinal("镜 15 · 新镜头", 1)).toBe("镜 01 · 新镜头");
    expect(renumberShotTitleOrdinal("镜 03", 12)).toBe("镜 12");
    expect(renumberShotTitleOrdinal("茶楼空镜跳过", 4)).toBe("茶楼空镜跳过");
    expect(renumberShotTitleOrdinal("Opening Title Card", 1)).toBe("Opening Title Card");
  });

  it("keeps shot ordinal titles unique and monotonic across insert-before, move, reorder, split, unsplit, duplicate, and delete", () => {
    const { store } = createTempStore();
    const demo = store.openDemoProject();
    const epId = demo.episodes[0]!.id;
    const scId = demo.scenes[0]!.id;
    const origShots = demo.shots
      .filter((s) => s.episodeId === epId)
      .sort((a, b) => a.orderIndex - b.orderIndex);
    const [s1, s2, s3] = origShots;

    // Give s3 a custom non-ordinal title to verify it is preserved untouched across reorders
    store.updateShot({ projectId: demo.project.id, shotId: s3!.id, title: "推门铜铃特写" });

    // 1. Insert before Shot 1 -> MUST renumber original 镜 01 -> 镜 02, 镜 02 -> 镜 03 (zero duplicate 镜 01!)
    const inserted = store.createShot({
      projectId: demo.project.id,
      episodeId: epId,
      sceneId: scId,
      beforeShotId: s1!.id,
    });
    const afterInsert = store
      .openProject(demo.project.id)
      .shots.filter((s) => s.episodeId === epId)
      .sort((a, b) => a.orderIndex - b.orderIndex);
    expect(afterInsert.map((s) => s.title)).toEqual([
      "镜 01 · 新镜头",
      "镜 02 · 雨后书店外景",
      "镜 03 · 林晚驻足橱窗",
      "推门铜铃特写",
    ]);

    // 2. Move inserted shot down -> ordinals stay 01, 02, 03, custom
    store.moveShot({ projectId: demo.project.id, shotId: inserted.id, direction: "down" });
    const afterMove = store
      .openProject(demo.project.id)
      .shots.filter((s) => s.episodeId === epId)
      .sort((a, b) => a.orderIndex - b.orderIndex);
    expect(afterMove.map((s) => s.title)).toEqual([
      "镜 01 · 雨后书店外景",
      "镜 02 · 新镜头",
      "镜 03 · 林晚驻足橱窗",
      "推门铜铃特写",
    ]);

    // 3. Delete inserted shot -> remaining shots renumber cleanly back to 01, 02, custom
    store.deleteShot({ projectId: demo.project.id, shotId: inserted.id });
    const afterDelete = store
      .openProject(demo.project.id)
      .shots.filter((s) => s.episodeId === epId)
      .sort((a, b) => a.orderIndex - b.orderIndex);
    expect(afterDelete.map((s) => s.title)).toEqual([
      "镜 01 · 雨后书店外景",
      "镜 02 · 林晚驻足橱窗",
      "推门铜铃特写",
    ]);

    // 4. Split Shot 1 at 2.0s -> Part A = 镜 01 · ...（前半）, Part B = 镜 02 · ...（后半）, next = 镜 03
    const splitRes = store.withProjectDb(demo.project.id, (db) =>
      splitShotAtTimeInDb(db, { projectId: demo.project.id, shotId: s1!.id, splitOffsetSec: 2.0 }),
    );
    const afterSplit = store
      .openProject(demo.project.id)
      .shots.filter((s) => s.episodeId === epId)
      .sort((a, b) => a.orderIndex - b.orderIndex);
    expect(afterSplit.map((s) => s.title)).toEqual([
      "镜 01 · 雨后书店外景（前半）",
      "镜 02 · 雨后书店外景（后半）",
      "镜 03 · 林晚驻足橱窗",
      "推门铜铃特写",
    ]);

    // 5. Undo split -> restores 镜 01, 镜 02, custom
    store.withProjectDb(demo.project.id, (db) =>
      unsplitShotInDb(db, {
        projectId: demo.project.id,
        firstShotId: splitRes.firstShotId,
        secondShotId: splitRes.secondShotId,
        snapshot: splitRes.snapshot,
      }),
    );
    const afterUnsplit = store
      .openProject(demo.project.id)
      .shots.filter((s) => s.episodeId === epId)
      .sort((a, b) => a.orderIndex - b.orderIndex);
    expect(afterUnsplit.map((s) => s.title)).toEqual([
      "镜 01 · 雨后书店外景",
      "镜 02 · 林晚驻足橱窗",
      "推门铜铃特写",
    ]);

    // 6. Duplicate Shot 1 -> Copy gets 镜 02 · ... · 副本, next becomes 镜 03
    const dupRes = store.withProjectDb(demo.project.id, (db) =>
      duplicateShotInDb(db, { projectId: demo.project.id, shotId: s1!.id }),
    );
    const afterDup = store
      .openProject(demo.project.id)
      .shots.filter((s) => s.episodeId === epId)
      .sort((a, b) => a.orderIndex - b.orderIndex);
    expect(afterDup.map((s) => s.title)).toEqual([
      "镜 01 · 雨后书店外景",
      "镜 02 · 雨后书店外景 · 副本",
      "镜 03 · 林晚驻足橱窗",
      "推门铜铃特写",
    ]);

    // 7. Reorder shots arbitrarily -> ordinals sync cleanly while custom title stays intact
    store.withProjectDb(demo.project.id, (db) =>
      reorderEpisodeShotsInDb(db, {
        projectId: demo.project.id,
        episodeId: epId,
        orderedShotIds: [s2!.id, s3!.id, dupRes.newShotId, s1!.id],
      }),
    );
    const afterReorder = store
      .openProject(demo.project.id)
      .shots.filter((s) => s.episodeId === epId)
      .sort((a, b) => a.orderIndex - b.orderIndex);
    expect(afterReorder.map((s) => s.title)).toEqual([
      "镜 01 · 林晚驻足橱窗",
      "推门铜铃特写",
      "镜 03 · 雨后书店外景 · 副本",
      "镜 04 · 雨后书店外景",
    ]);

    store.closeAll();
  });

  it("evaluateEpisodeExportReadiness reports Episode SRT count/mode accurately (including null episodeId fallback)", () => {
    const { store } = createTempStore();
    const demo = store.openDemoProject();
    const epId = demo.episodes[0]!.id;

    // Per-shot mode by default (3 demo shots all have subtitles)
    const perShot = evaluateEpisodeExportReadiness(demo, epId);
    expect(perShot.subtitleMode).toBe("per_shot");
    expect(perShot.subtitleCount).toBe(3);

    // Enable 2-cue Episode SRT (plus 1 invalid zero-length cue that must be ignored)
    const wsWithSrt = structuredClone(demo);
    wsWithSrt.episodes[0]!.subtitleCues = [
      { id: "c1", startSec: 0.5, endSec: 3.5, text: "第一句跨镜字幕。" },
      { id: "c2", startSec: 4.0, endSec: 8.5, text: "第二句跨镜字幕。" },
      { id: "c3", startSec: 9.0, endSec: 9.0, text: "无效零时长" },
    ];
    // Mark shot 1 as needs_review to also prove Episode SRT suppresses per-shot needs_review even when episodeId is null!
    wsWithSrt.shots[0]!.subtitleAlignmentStatus = "needs_review";

    // Unbound legacy subtitles must not be treated as current after edit-clock validation.
    const unbound = evaluateEpisodeExportReadiness(wsWithSrt, epId);
    expect(unbound.subtitleMode).toBe("per_shot");
    expect(unbound.formalBlockingIssues.some((i) => i.shotId === "__episode_srt_stale__")).toBe(true);
    wsWithSrt.episodes[0]!.subtitleCutDigest = episodeSubtitleCutDigest(wsWithSrt, epId);

    const srtExplicit = evaluateEpisodeExportReadiness(wsWithSrt, epId);
    expect(srtExplicit.subtitleMode).toBe("episode_srt");
    expect(srtExplicit.subtitleCount).toBe(2);
    expect(srtExplicit.formalBlockingIssues.some((i) => i.shotId === "__episode_srt_stale__")).toBe(false);
    expect(srtExplicit.formalBlockingIssues.some((i) => i.reason.includes("拆镜字幕待核对"))).toBe(false);

    const srtNullFallback = evaluateEpisodeExportReadiness(wsWithSrt, null);
    expect(srtNullFallback.subtitleMode).toBe("episode_srt");
    expect(srtNullFallback.subtitleCount).toBe(2);
    expect(srtNullFallback.formalBlockingIssues.some((i) => i.reason.includes("拆镜字幕待核对"))).toBe(false);

    store.closeAll();
  });
});
