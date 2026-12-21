import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { saveEpisodeBgmCues } from "./bgm-cues-store";
import { ProjectStore } from "./project-store";
import {
  duplicateShotInDb,
  splitShotAtTimeInDb,
  unsplitShotInDb,
} from "./shot-timeline-ops";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("M2 SQLite automatic episode BGM cue remapping on shot topology mutations", () => {
  it("automatically remaps persisted SQLite episode BGM cues across split, unsplit, duplicate, create, and delete", () => {
    const root = mkdtempSync(path.join(tmpdir(), "aivora-m2-bgm-db-"));
    tempDirs.push(root);
    const store = new ProjectStore(root);
    try {
      const ws = store.createProject({ name: "涟漪联动测试", aspectRatio: "16:9", stylePreset: "电影写实" });
      const projectId = ws.project.id;
      const ep = ws.episodes[0]!;
      const sc = ws.scenes.find((s) => s.episodeId === ep.id)!;
      while (store.openProject(projectId).shots.filter((s) => s.episodeId === ep.id).length < 3) {
        store.createShot({ projectId, episodeId: ep.id, sceneId: sc.id });
      }
      const epShots = store
        .openProject(projectId)
        .shots.filter((s) => s.episodeId === ep.id)
        .sort((a, b) => a.orderIndex - b.orderIndex);
      expect(epShots.length).toBeGreaterThanOrEqual(3);

      saveEpisodeBgmCues(store, {
        projectId,
        episodeId: ep.id,
        bgmCues: [
          {
            id: "bgm_span",
            assetId: null,
            mood: "suspense",
            startOffsetSec: 0,
            startShotIndex: 0,
            endShotIndex: 1,
            volumeDb: -15,
            fadeInSec: 0.5,
            fadeOutSec: 0.8,
          },
          {
            id: "bgm_tail",
            assetId: null,
            mood: "epic_climax",
            startOffsetSec: 0,
            startShotIndex: 2,
            endShotIndex: 2,
            volumeDb: -14,
            fadeInSec: 0.3,
            fadeOutSec: 0.8,
          },
        ],
      });

      const splitRes = store.withProjectDb(projectId, (db) =>
        splitShotAtTimeInDb(db, {
          projectId,
          shotId: epShots[0]!.id,
          splitOffsetSec: 1.5,
        }),
      );
      const cuesAfterSplit = store.openProject(projectId).episodes.find((e) => e.id === ep.id)!.bgmCues!;
      expect(cuesAfterSplit[0]).toMatchObject({ id: "bgm_span", startShotIndex: 0, endShotIndex: 2 });
      expect(cuesAfterSplit[1]).toMatchObject({ id: "bgm_tail", startShotIndex: 3, endShotIndex: 3 });

      store.withProjectDb(projectId, (db) =>
        unsplitShotInDb(db, {
          projectId,
          firstShotId: splitRes.firstShotId,
          secondShotId: splitRes.secondShotId,
          snapshot: splitRes.snapshot,
        }),
      );
      const cuesAfterUnsplit = store.openProject(projectId).episodes.find((e) => e.id === ep.id)!.bgmCues!;
      expect(cuesAfterUnsplit[0]).toMatchObject({ id: "bgm_span", startShotIndex: 0, endShotIndex: 1 });
      expect(cuesAfterUnsplit[1]).toMatchObject({ id: "bgm_tail", startShotIndex: 2, endShotIndex: 2 });

      const shotsBeforeDup = store
        .openProject(projectId)
        .shots.filter((s) => s.episodeId === ep.id)
        .sort((a, b) => a.orderIndex - b.orderIndex);
      const dupRes = store.withProjectDb(projectId, (db) =>
        duplicateShotInDb(db, { projectId, shotId: shotsBeforeDup[2]!.id }),
      );
      const cuesAfterDup = store.openProject(projectId).episodes.find((e) => e.id === ep.id)!.bgmCues!;
      expect(cuesAfterDup[1]).toMatchObject({ id: "bgm_tail", startShotIndex: 2, endShotIndex: 3 });

      store.deleteShot({ projectId, shotId: dupRes.newShotId });
      const cuesAfterDel = store.openProject(projectId).episodes.find((e) => e.id === ep.id)!.bgmCues!;
      expect(cuesAfterDel[1]).toMatchObject({ id: "bgm_tail", startShotIndex: 2, endShotIndex: 2 });
    } finally {
      store.closeAll();
    }
  });
});
