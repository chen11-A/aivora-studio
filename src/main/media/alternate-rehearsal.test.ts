import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  previewTimelineSnapshotKey, rehearsalScope, type PreviewTimelineRequest, type PreviewTimelineResult,
} from "../../shared/preview-timeline";
import { ProjectWorkspaceSchema } from "../../shared/types/domain";
import { verifiedRehearsalTimeline } from "./alternate-rehearsal";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { force: true, recursive: true });
});

function fixture(native = false) {
  const dir = mkdtempSync(join(tmpdir(), "aivora-ab-"));
  dirs.push(dir);
  mkdirSync(join(dir, "assets"));
  writeFileSync(join(dir, "project.db"), "fixture");
  const source = (name: string) => {
    const mediaPath = "assets/" + name;
    writeFileSync(join(dir, mediaPath), name);
    return { mediaPath, mediaSha256: createHash("sha256").update(name).digest("hex") };
  };
  const stamp = "2026-12-26T01:00:00Z";
  const ws = ProjectWorkspaceSchema.parse({
    dirPath: dir, project: { id: "p", name: "试排", createdAt: stamp, updatedAt: stamp },
    episodes: [{ id: "e", projectId: "p", orderIndex: 0, title: "第一集", scriptText: "", updatedAt: stamp }],
    assets: [], scenes: [], jobs: [],
    shots: [{
      id: "s", sceneId: "scene", episodeId: "e", orderIndex: 0, title: "取信", updatedAt: stamp,
      selectedVideoTakeId: "video", nativeAudioEnabled: native, selectedSpeechTakeId: "vo", dialogue: "听",
      audioMode: native ? "native_dialogue" : "ambient_plus_vo",
      preservedNativeAudio: { ...source("room.mp4"), trimOutSec: 4, capturedDialogue: "" },
    }],
    takes: [
      { id: "video", versionNumber: 3, shotId: "s", kind: "video", ...source("take.mp4"), hasAudio: true, createdAt: stamp },
      { id: "vo", versionNumber: 1, shotId: "s", kind: "speech", ...source("dub.wav"), hasAudio: true, createdAt: stamp },
    ],
  });
  const request = (): PreviewTimelineRequest => ({
    projectId: "p", episodeId: "e", rehearsal: { confirmed: true, shotId: "s", scope: rehearsalScope(ws, "e", "s") },
  });
  const success: PreviewTimelineResult = { ok: true, timeline: {
    projectId: "p", episodeId: "e", snapshotKey: previewTimelineSnapshotKey(ws, "e"), totalDurationSec: 4,
    windows: [{ shotId: "s", index: 0, startSec: 0, endSec: 4, durationSec: 4,
      visualTakeId: "video", speechTakeId: native ? null : "vo", spokenDurationSec: null, speechOffsetSec: 0,
      trimInSec: 0, trimOutSec: 4, activePlaybackSec: 4, playbackRate: 1,
      lastIncludedVideoTimeSec: 3.96, freezeTailSec: 0, outgoingTransition: null,
    }], cues: [],
  } };
  const preview = vi.fn(async (): Promise<PreviewTimelineResult> => success);
  const open = vi.fn(() => ws);
  const run = () => verifiedRehearsalTimeline(request(), open, preview);
  const replace = (name: string) => writeFileSync(join(dir, "assets", name), "x".repeat(name.length));
  return { ws, open, preview, request, run, replace, success };
}

describe("opt-in local rehearsal checks the effective files on every request", () => {
  it("requires confirmation before opening the project and refuses an unconfirmed digest", async () => {
    const f = fixture();
    await expect(verifiedRehearsalTimeline({ projectId: "p", episodeId: "e" }, f.open, f.preview))
      .resolves.toMatchObject({ ok: false, message: expect.stringContaining("尚未确认") });
    expect(f.open).not.toHaveBeenCalled();
    f.ws.takes[0]!.mediaSha256 = null;
    await expect(f.run()).resolves.toMatchObject({ ok: false, message: expect.stringContaining("摘要") });
    expect(f.preview).not.toHaveBeenCalled();
  });

  it.each([["take.mp4", "视频"], ["dub.wav", "配音"], ["room.mp4", "保留原声"]] as const)(
    "detects same-size replacement before replay of %s", async (file, label) => {
      const f = fixture();
      await expect(f.run()).resolves.toMatchObject({ ok: true, verifiedRehearsalScope: f.request().rehearsal!.scope });
      f.replace(file);
      await expect(f.run()).resolves.toMatchObject({ ok: false, message: expect.stringContaining(label) });
      expect(f.preview).toHaveBeenCalledTimes(1);
    },
  );

  it("checks embedded audio with its adopted video, ignoring disabled dubbing and preserved tracks", async () => {
    const f = fixture(true);
    f.replace("dub.wav");
    f.replace("room.mp4");
    await expect(f.run()).resolves.toMatchObject({ ok: true });
    f.replace("take.mp4");
    await expect(f.run()).resolves.toMatchObject({ ok: false, message: expect.stringContaining("片内音轨") });
  });

  it("rejects an identically named copy and a shot changed in another window during the probe", async () => {
    const f = fixture();
    const other = fixture();
    await expect(verifiedRehearsalTimeline(f.request(), other.open, other.preview)).resolves.toMatchObject({ ok: false });
    expect(other.preview).not.toHaveBeenCalled();
    const changed = structuredClone(f.ws);
    changed.shots[0]!.selectedSpeechTakeId = null;
    f.open.mockReturnValueOnce(f.ws).mockReturnValueOnce(changed);
    await expect(f.run()).resolves.toMatchObject({ ok: false, message: expect.stringContaining("已变") });
    expect(f.preview).toHaveBeenCalledTimes(1);
  });

  it("refuses media changed while preparing the timeline", async () => {
    const f = fixture();
    f.preview.mockImplementationOnce(async () => {
      writeFileSync(join(f.ws.dirPath, "assets", "room.mp4"), "longer replacement during probe");
      return f.success;
    });
    await expect(f.run()).resolves.toMatchObject({ ok: false, message: expect.stringContaining("改变") });
  });
});
