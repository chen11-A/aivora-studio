import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createProject, openProject, getEpisodeOverlayStatus, compileCurrentOverlay,
  type ProjectAsset, type ProjectCommand, type ProjectRepository } from "./index";
import { compileTimeline, trimClip, type TimelineDocument } from "../timeline";
import { overlayTimelineBasis, sampleOverlayFrame, type OverlayDocument } from "../overlay/domain";
import { importMedia } from "../media";
import { runMedia } from "../media/process";

const RATE = { num: 30, den: 1 };
const EMPTY: TimelineDocument = { version: 1, width: 64, height: 64, frameRate: RATE, tracks: [] };
const tools = { ffmpegPath: process.env.AIVORA_FFMPEG_PATH || process.env.FFMPEG_PATH || "ffmpeg",
  ffprobePath: process.env.AIVORA_FFPROBE_PATH || process.env.FFPROBE_PATH || "ffprobe" };
function basis(timeline: TimelineDocument) { return overlayTimelineBasis(compileTimeline(timeline)); }
function v1(assetId: string, duration = 240_000): TimelineDocument {
  return { ...EMPTY, tracks: [{ id: "v", kind: "video", clips: [{ id: "picture", assetId, sourceInTick: 0, sourceOutTick: duration, timelineStartTick: 0 }] }] };
}
function stillOverlay(asset: ProjectAsset): OverlayDocument {
  return { version: 1, clips: [{ id: "card", assetId: asset.id, sha256: asset.sha256, kind: "still",
    sourceInTick: 0, sourceOutTick: 0, timelineStartTick: 80_000, timelineEndTick: 200_000,
    width: .5, height: .5, keyframes: [{ frameOffset: 0, x: 0, y: 0, opacity: 1 },
      { frameOffset: 5, x: .5, y: .5, opacity: .25 }] }] };
}
const validateTimeline = (value: TimelineDocument, assets: readonly ProjectAsset[]) => {
  const plan = compileTimeline(value);
  for (const span of [...plan.videoSpans, ...plan.audioSpans]) {
    const registered = assets.find((asset) => asset.id === span.assetId);
    if (!registered || (registered.durationTick ?? 0) < span.sourceOutTick) throw new Error("基准画面素材无效");
  }
};

describe("per-episode overlay persistence through SQLite", () => {
  let root: string, dir: string, repo: ProjectRepository<TimelineDocument>, serial: number;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "aivora-overlay-state-")); dir = join(root, "project");
    repo = createProject(dir, { title: "overlay", episodes: [{ id: "e1", title: "一" }, { id: "e2", title: "二" }], timeline: EMPTY }, validateTimeline);
    serial = 0;
  });
  afterEach(() => { repo.close(); rmSync(root, { force: true, recursive: true }); });
  const run = (command: ProjectCommand<TimelineDocument>) => repo.execute({ expectedRevision: repo.snapshot().revision, operationId: `op-${++serial}`, command });
  function reopen() { repo.close(); repo = openProject(dir, validateTimeline); }
  function synthetic(name: string, kind: "image" | "video" | "audio", durationTick: number): ProjectAsset {
    const bytes = Buffer.from(name);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const asset: ProjectAsset = { id: sha256, sha256, name, byteLength: bytes.length, kind, durationTick,
      relativePath: `media/${sha256}.${kind === "image" ? "png" : kind === "video" ? "mp4" : "wav"}` };
    mkdirSync(join(dir, "media"), { recursive: true }); writeFileSync(join(dir, asset.relativePath), bytes);
    run({ type: "addAsset", asset }); return asset;
  }
  function seed() {
    const video = synthetic("base", "video", 480_000), image = synthetic("still", "image", 0);
    const timeline = v1(video.id); run({ type: "replaceTimeline", timeline });
    return { video, image, timeline, document: stillOverlay(image) };
  }

  it("persists actual imported PNG/MP4, compiled frame placement, one Undo/redo and reopen", async () => {
    const videoPath = join(root, "base.mp4"), imgPath = join(root, "card.png");
    await runMedia(tools.ffmpegPath, ["-v", "error", "-f", "lavfi", "-i", "color=c=blue:s=64x64:r=30:d=1",
      "-c:v", "libx264", "-threads", "1", "-pix_fmt", "yuv420p", "-r", "30", "-video_track_timescale", "240000", videoPath]);
    await runMedia(tools.ffmpegPath, ["-v", "error", "-f", "lavfi", "-i", "color=c=red:s=32x32",
      "-frames:v", "1", "-threads", "1", "-c:v", "png", imgPath]);
    const register = async (path: string) => {
      const media = await importMedia(path, dir, tools);
      const { id, kind, name, sha256, byteLength, durationTick, relativePath } = media;
      const asset = { id, kind, name, sha256, byteLength, durationTick, relativePath };
      run({ type: "addAsset", asset }); return asset;
    };
    const video = await register(videoPath), image = await register(imgPath);
    const timeline = v1(video.id); run({ type: "replaceTimeline", timeline });
    const doc = stillOverlay(image);
    const state = run({ type: "setEpisodeOverlay", episodeId: "e1", document: doc, timelineBasis: basis(timeline) });
    expect(getEpisodeOverlayStatus(state)?.status).toBe("current");
    expect(sampleOverlayFrame(compileCurrentOverlay(state)!, 10)).toMatchObject({ clipId: "card", x: 0, y: 0, opacityByte: 255 });
    expect(await repo.verifyAssets()).toEqual([]);
    reopen(); expect(repo.snapshot()).toEqual(state);
    const undone = repo.undo(state.revision, "undo-overlay");
    expect(getEpisodeOverlayStatus(undone)).toBeUndefined();
    expect(undone.timeline).toEqual(state.timeline);
    expect(undone.assets).toEqual(state.assets);
    expect(repo.redo(undone.revision, "redo-overlay").production.episodeOverlays).toEqual(state.production.episodeOverlays);
  }, 30_000);

  it("trim retains overlay intent and marks stale; explicit rebind uses current exact basis and only valid ranges; undo restores stale/current state", () => {
    const { timeline, document } = seed();
    const saved = run({ type: "setEpisodeOverlay", episodeId: "e1", document, timelineBasis: basis(timeline) });
    const trimmed = trimClip(timeline, "v", "picture", 0, 160_000);
    const stale = run({ type: "replaceTimeline", timeline: trimmed });
    expect(stale.production.episodeOverlays).toEqual(saved.production.episodeOverlays);
    expect(getEpisodeOverlayStatus(stale)?.status).toBe("stale");
    expect(() => compileCurrentOverlay(stale)).toThrow("重新绑定");
    reopen(); expect(getEpisodeOverlayStatus(repo.snapshot())?.status).toBe("stale");
    expect(() => run({ type: "setEpisodeOverlay", episodeId: "e1", document, timelineBasis: basis(timeline) })).toThrow("已变化");
    expect(() => run({ type: "setEpisodeOverlay", episodeId: "e1", document, timelineBasis: basis(trimmed) })).toThrow("主画面内");
    const adjusted = structuredClone(document); adjusted.clips[0]!.timelineEndTick = 160_000;
    const rebound = run({ type: "setEpisodeOverlay", episodeId: "e1", document: adjusted, timelineBasis: basis(trimmed) });
    expect(getEpisodeOverlayStatus(rebound)?.status).toBe("current");
    expect(compileCurrentOverlay(rebound)?.totalFrames).toBe(20);
    const undoRebind = repo.undo(rebound.revision, "undo-rebind");
    expect(getEpisodeOverlayStatus(undoRebind)?.status).toBe("stale");
    const undoTrim = repo.undo(undoRebind.revision, "undo-trim");
    expect(getEpisodeOverlayStatus(undoTrim)?.status).toBe("current");
    expect(undoTrim.production.episodeOverlays).toEqual(saved.production.episodeOverlays);
  });

  it("per-episode binding and Undo switch, clear explicit stale overlay with empty doc, no unrelated media loss", () => {
    const { video, image, timeline, document } = seed();
    run({ type: "setEpisodeOverlay", episodeId: "e1", document, timelineBasis: basis(timeline) });
    const switched = run({ type: "selectEpisode", episodeId: "e2", initialTimeline: EMPTY });
    expect(getEpisodeOverlayStatus(switched)).toBeUndefined();
    expect(getEpisodeOverlayStatus(switched, "e1")?.status).toBe("current");
    expect(() => run({ type: "setEpisodeOverlay", episodeId: "e1", document, timelineBasis: basis(timeline) })).toThrow("当前分集");
    const timeline2 = v1(video.id, 320_000);
    run({ type: "replaceTimeline", timeline: timeline2 });
    const doc2 = stillOverlay(image); doc2.clips[0]!.id = "e2-card";
    run({ type: "setEpisodeOverlay", episodeId: "e2", document: doc2, timelineBasis: basis(timeline2) });
    const back = run({ type: "selectEpisode", episodeId: "e1" });
    expect(getEpisodeOverlayStatus(back)?.record.document).toEqual(document);
    expect(back.production.episodeOverlays).toHaveLength(2);
    const short = trimClip(timeline, "v", "picture", 0, 160_000);
    run({ type: "replaceTimeline", timeline: short });
    const cleared = run({ type: "setEpisodeOverlay", episodeId: "e1", document: { version: 1, clips: [] }, timelineBasis: basis(short) });
    expect(compileCurrentOverlay(cleared)).toBeUndefined();
    expect(getEpisodeOverlayStatus(cleared, "e2")?.record.document).toEqual(doc2);
    expect(repo.undo(cleared.revision, "undo-delete").production.episodeOverlays).toHaveLength(2);
  });

  it("rejects digest, kind, duration, unsupported overlap and invalid episode atomically", () => {
    const { video, timeline, document } = seed();
    const bad = structuredClone(document); bad.clips[0]!.sha256 = "0".repeat(64);
    const runOverlay = (doc: OverlayDocument, episodeId = "e1") => run({ type: "setEpisodeOverlay", episodeId, document: doc, timelineBasis: basis(timeline) });
    const before = repo.snapshot();
    expect(() => runOverlay(bad)).toThrow("摘要");
    const wrongKind = structuredClone(document); wrongKind.clips[0]!.assetId = video.id; wrongKind.clips[0]!.sha256 = video.sha256;
    expect(() => runOverlay(wrongKind)).toThrow("类型错配");
    const tooLong = structuredClone(wrongKind); tooLong.clips[0]!.kind = "video"; tooLong.clips[0]!.sourceInTick = 440_000; tooLong.clips[0]!.sourceOutTick = 560_000;
    expect(() => runOverlay(tooLong)).toThrow("实际素材时长");
    const overlap = { ...document, clips: [...document.clips, { ...document.clips[0]!, id: "overlap" }] };
    expect(() => runOverlay(overlap)).toThrow("不重叠");
    expect(() => runOverlay(document, "missing")).toThrow("当前分集");
    expect(repo.snapshot()).toEqual(before);
  });
});
