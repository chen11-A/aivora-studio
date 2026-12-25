import { expect, it } from "vitest";
import { episodeSubtitleCutDigest, episodeSubtitleFixedDigest, isEpisodeSubtitleTrackStale } from "./episode-subtitle-track";
import type { ProjectWorkspace } from "./types/domain";

it("keeps subtitle content while a changed visual waits for explicit review and restores the old binding", () => {
  const shot = { id: "s", episodeId: "e", orderIndex: 0, selectedVideoTakeId: "v1", durationSec: 3, trimInSec: 0, trimOutSec: 3, dialogue: "", speaker: "", speakerStatus: "unconfirmed" };
  const episode = { id: "e", subtitleCues: [{ id: "c", text: "信纸", startSec: 0, endSec: 2 }], subtitleCutDigest: "" };
  const workspace = { shots: [shot], episodes: [episode], takes: [{ id: "v1", shotId: "s", kind: "video", mediaSha256: "one" }, { id: "v2", shotId: "s", kind: "video", mediaSha256: "two" }], assets: [] } as unknown as ProjectWorkspace;
  expect(isEpisodeSubtitleTrackStale(workspace, workspace.episodes[0])).toBe(true);
  episode.subtitleCutDigest = episodeSubtitleCutDigest(workspace, "e");
  expect(isEpisodeSubtitleTrackStale(workspace, workspace.episodes[0])).toBe(false);
  shot.selectedVideoTakeId = "v2";
  expect(isEpisodeSubtitleTrackStale(workspace, workspace.episodes[0])).toBe(true);
  expect(episode.subtitleCues[0]!.text).toBe("信纸");
  shot.selectedVideoTakeId = "v1";
  expect(isEpisodeSubtitleTrackStale(workspace, workspace.episodes[0])).toBe(false);
  episode.subtitleCutDigest = episodeSubtitleFixedDigest(workspace, "e");
  shot.selectedVideoTakeId = "v2";
  expect(isEpisodeSubtitleTrackStale(workspace, workspace.episodes[0])).toBe(true);
});
