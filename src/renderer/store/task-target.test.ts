import { expect, it } from "vitest";
import { addressProblem, issueAddress, issueTargetLabel, jobTargets } from "./task-target";
import { JobSchema, ProjectWorkspaceSchema } from "@shared/types/domain";
import { buildMultiSpeechSnapshot } from "@shared/speech-selection";

function fixture() {
  const turns = ["one", "two"].map(id => ({ id, text: "同一句", speaker: "甲", speakerAssetId: "a", voiceId: "voice" }));
  const updatedAt = "2026-12-26T00:00:00Z";
  const origin = { projectId: "p", episodeId: "e", shotId: "s", assetId: null, kind: "speech" };
  const job = JobSchema.parse({
    id: "j", projectId: origin.projectId, shotId: origin.shotId, kind: origin.kind, status: "succeeded",
    providerSnapshot: JSON.stringify({ taskOrigin: origin }), idempotencyKey: "speech-j",
    inputSha256: "a".repeat(64), progress: 100, createdAt: updatedAt, updatedAt,
  });
  const ws = ProjectWorkspaceSchema.parse({
    dirPath: "fixture", project: { id: "p", name: "定位测试", createdAt: updatedAt, updatedAt }, jobs: [job],
    episodes: ["e", "other"].map((id, orderIndex) => ({
      id, projectId: "p", orderIndex, title: id, scriptText: "", updatedAt,
    })),
    scenes: [{ id: "scene", episodeId: "e", orderIndex: 0, title: "场景" }],
    shots: [{ id: "s", episodeId: "e", sceneId: "scene", orderIndex: 0, title: "镜头", updatedAt,
      dialogueTurns: turns, selectedSpeechTakeId: "voice", speechOffsetSec: 0.5 }],
    takes: [{ id: "voice", shotId: "s", kind: "speech", jobId: job.id, versionNumber: 1,
      mediaPath: "voice.wav", isSelected: true, createdAt: updatedAt,
      promptSnapshot: buildMultiSpeechSnapshot(turns, [
        { turnId: "one", startSec: 0, endSec: 0.8 },
        { turnId: "two", startSec: 1.7, endSec: 2.6 },
      ]) }],
    assets: [{ id: "a", projectId: "p", kind: "character", name: "甲", updatedAt }],
  });
  return { ws, job };
}

it("locates duplicate lines by the selected speech job and stable turn ID, taking the voice cut into account", () => {
  const { ws, job } = fixture();
  const lines = () => jobTargets(ws, job).routes.flatMap(r => r.address.turnId ? [r.address] : []);
  expect(lines()).toMatchObject([{ turnId: "one", offsetSec: 0 }, { turnId: "two", offsetSec: 1.2 }]);
  ws.shots[0]!.speechTrimEndSec = 1;
  expect(lines()).toHaveLength(1);
  ws.takes[0]!.jobId = null;
  expect(lines()).toEqual([]);
  ws.takes[0]!.jobId = job.id;
  ws.shots[0]!.dialogueTurns![0]!.text = "已改";
  expect(lines()).toEqual([]);
});

it("refuses wrong work, wrong episode, malformed origin, removed shot and stale subtitle", () => {
  const { ws, job } = fixture();
  expect(jobTargets(ws, { ...job, projectId: "other" }).routes).toEqual([]);
  expect(jobTargets(ws, { ...job, providerSnapshot: "{" }).routes).toEqual([]);
  ws.shots[0]!.episodeId = "other";
  expect(jobTargets(ws, job).routes).toEqual([]);
  ws.shots = [];
  expect(jobTargets(ws, job).routes).toEqual([]);
  const cue = { id: "line", startSec: 0, endSec: 1, text: "原句" };
  ws.episodes[0]!.subtitleCues = [{ ...cue, startSec: 0.5 }];
  expect(addressProblem(ws, { ...issueAddress("p", "e", "__episode_srt_stale__"), episodeCue: cue })).toContain("字幕");
});

it("treats script and episode-level subtitle issues as stages rather than shot zero", () => {
  expect(issueAddress("p", "e", "__script_stale__")).toMatchObject({ shotId: null, stage: "script", episodeId: "e" });
  expect(issueAddress("p", "e", "__episode_srt_stale__")).toMatchObject({ shotId: null, stage: "editor", tab: "subtitle" });
  expect(issueTargetLabel("__episode_srt_stale__", 0)).toBe("整集字幕");
  expect(issueTargetLabel("__script_stale__", 0)).toBe("剧本");
  expect(issueTargetLabel("s", 0)).not.toContain("0");
});
