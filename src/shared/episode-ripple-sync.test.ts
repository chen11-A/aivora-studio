import { describe, expect, it } from "vitest";
import {
  remapEpisodeBgmCuesOnShotTopologyChange,
  rippleEpisodeSubtitleCues,
} from "./episode-ripple-sync";
import type { EpisodeBgmCue, EpisodeSubtitleCue } from "./types/domain";

describe("M2 episode SRT ripple sync and BGM shot-range topology math", () => {
  it("ripples episode SRT cues cleanly across before, spanning, and after pivot timestamps", () => {
    const cues: EpisodeSubtitleCue[] = [
      { id: "c1", startSec: 0.2, endSec: 2.0, text: "第一句" },
      { id: "c2", startSec: 2.2, endSec: 4.2, text: "跨切点台词" },
      { id: "c3", startSec: 4.5, endSec: 6.5, text: "后续台词" },
    ];

    const expanded = rippleEpisodeSubtitleCues(cues, 3.0, 1.5);
    expect(expanded[0]).toEqual(cues[0]);
    expect(expanded[1]).toEqual({ ...cues[1], startSec: 2.2, endSec: 5.7 });
    expect(expanded[2]).toEqual({ ...cues[2], startSec: 6.0, endSec: 8.0 });

    const shrunk = rippleEpisodeSubtitleCues(cues, 3.0, -2.0);
    expect(shrunk[0]).toEqual(cues[0]);
    expect(shrunk[1]!.endSec).toBeGreaterThan(shrunk[1]!.startSec);
    expect(shrunk[2]).toEqual({ ...cues[2], startSec: 3.0, endSec: 5.0 });
  });

  it("remaps EpisodeBgmCue startShotIndex/endShotIndex across insert, split, duplicate, and delete", () => {
    const baseCues: EpisodeBgmCue[] = [
      {
        id: "bgm_a",
        assetId: null,
        mood: "suspense",
        startOffsetSec: 0,
        startShotIndex: 0,
        endShotIndex: 1,
        volumeDb: -16,
        fadeInSec: 0.5,
        fadeOutSec: 0.8,
      },
      {
        id: "bgm_b",
        assetId: null,
        mood: "warm_healing",
        startOffsetSec: 0,
        startShotIndex: 2,
        endShotIndex: 2,
        volumeDb: -16,
        fadeInSec: 0.5,
        fadeOutSec: 0.8,
      },
    ];

    const afterSplit = remapEpisodeBgmCuesOnShotTopologyChange(baseCues, {
      kind: "split",
      shotIndex: 1,
      newShotCount: 4,
    });
    expect(afterSplit[0]).toMatchObject({ id: "bgm_a", startShotIndex: 0, endShotIndex: 2 });
    expect(afterSplit[1]).toMatchObject({ id: "bgm_b", startShotIndex: 3, endShotIndex: 3 });

    const afterInsert0 = remapEpisodeBgmCuesOnShotTopologyChange(afterSplit, {
      kind: "insert",
      shotIndex: 0,
      newShotCount: 5,
    });
    expect(afterInsert0[0]).toMatchObject({ startShotIndex: 1, endShotIndex: 3 });
    expect(afterInsert0[1]).toMatchObject({ startShotIndex: 4, endShotIndex: 4 });

    const afterDeleteSole = remapEpisodeBgmCuesOnShotTopologyChange(afterInsert0, {
      kind: "delete",
      shotIndex: 4,
      newShotCount: 4,
    });
    expect(afterDeleteSole).toHaveLength(1);
    expect(afterDeleteSole[0]).toMatchObject({ id: "bgm_a", startShotIndex: 1, endShotIndex: 3 });
  });
});
