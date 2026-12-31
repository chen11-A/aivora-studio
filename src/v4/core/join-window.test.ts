import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { compileCurrentOverlay, createProject, openProject, type ProjectCommand } from "./index";
import { importMedia, renderPcm } from "../media";
import { overlayTimelineBasis } from "../overlay/domain";
import { prepareJoinWindow } from "../production/join-window";
import { compileTimeline, type TimelineDocument } from "../timeline";

const tools = {
  ffmpegPath: process.env.AIVORA_V4_FFMPEG || process.env.AIVORA_FFMPEG_PATH || "ffmpeg",
  ffprobePath: process.env.AIVORA_V4_FFPROBE || process.env.AIVORA_FFPROBE_PATH || "ffprobe",
};
const second = 240_000;
const empty: TimelineDocument = { version: 1, width: 64, height: 64, frameRate: { num: 30, den: 1 }, tracks: [] };

function ff(args: string[]) {
  const r = spawnSync(tools.ffmpegPath, ["-nostdin", "-v", "error", "-threads", "1", "-filter_threads", "1", ...args],
    { maxBuffer: 4 * 1024 * 1024, windowsHide: true });
  if (r.status !== 0) throw r.error ?? Error(r.stderr.toString());
  return r.stdout;
}
const pcm = (path: string) => ff(["-i", path, "-map", "0:a", "-c:a", "pcm_f32le", "-f", "f32le", "pipe:1"]);

it("joins a 2+3 second shot in SQLite, rechecks original sound and V2 bytes on apply/redo, and preserves PCM", async () => {
  const root = mkdtempSync(join(tmpdir(), "v4-join-"));
  const dir = join(root, "project");
  const lines = ["靠近。", "抽信。", "读信。"];
  let repo = createProject(dir, { title: "局部换画", timeline: empty, scriptText: lines.join(""),
    episodes: [{ id: "e", title: "一" }] });
  const run = (command: ProjectCommand<TimelineDocument>) =>
    repo.execute({ operationId: randomUUID(), expectedRevision: repo.snapshot().revision, command });
  const reopen = () => { repo.close(); repo = openProject<TimelineDocument>(dir); };
  async function register(file: string) {
    const { id, kind, name, sha256, byteLength, durationTick, relativePath } = await importMedia(file, dir, tools);
    const asset = { id, kind, name, sha256, byteLength, durationTick, relativePath };
    run({ type: "addAsset", asset });
    return asset;
  }
  async function video(color: string, duration: number) {
    const path = join(root, color + ".mov");
    // A sample-index ramp exposes any one-sample shift across the internal cut.
    ff(["-f", "lavfi", "-i", `color=c=${color}:s=64x64:r=24:d=${duration}`,
      ...(color === "red" ? ["-f", "lavfi", "-i", "aevalsrc=n/480000|-n/480000:s=48000:d=5:c=stereo"] : []),
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "pcm_f32le", path]);
    return register(path);
  }
  const mix = async (file: string) => {
    const path = join(root, file);
    await renderPcm(compileTimeline(repo.snapshot().timeline), id => repo.resolveAssetPath(id), path, tools);
    return pcm(path);
  };
  try {
    const scriptRevision = repo.snapshot().film.scriptRevision;
    const outlineId = "outline", proposalId = "plan", sceneId = "scene";
    const beats = lines.map((text, i) => ({ id: "b" + i, kind: "action" as const, sceneId, text,
      sourceStart: 3 * i, sourceEnd: 3 * i + 3 }));
    run({ type: "setFilmOutline", outline: { id: outlineId, scriptRevision, entities: [],
      scenes: [{ id: sceneId, title: "书店", episodeId: "e" }], beats } });
    const shots = beats.map((beat, i) => ({ id: String(i + 17), title: beat.text, beatIds: [beat.id], sceneId,
      durationTick: (i === 1 ? 5 : 1) * second, lines: [], referenceEntityIds: [] }));
    run({ type: "addDirectorProposal", proposal: { id: proposalId, outlineId, scriptRevision, shots } });
    run({ type: "adoptDirectorProposal", proposalId });
    const base = await video("red", 5), verify = await video("blue", 5), fit = await video("yellow", 3);
    const adjacent = await video("green", 1);
    const still = join(root, "ink.png");
    ff(["-f", "lavfi", "-i", "color=c=black:s=64x64", "-frames:v", "1", "-c:v", "png", "-threads", "1", still]);
    const ink = await register(still);
    const uses = [adjacent, base, adjacent];
    function take(id: string, shotId: string, asset: typeof base) {
      run({ type: "addShotTake", take: { id, shotId, assetId: asset.id, scriptRevision, outlineId, proposalId,
        referenceCandidateIds: [], sourceInTick: 0, sourceOutTick: asset.durationTick } });
    }
    for (const [i, shot] of shots.entries()) take(shot.id, shot.id, uses[i]!);
    take("verify", "18", verify);
    take("fit", "18", fit);
    const timeline: TimelineDocument = { ...empty, tracks: [{ id: "v", kind: "video",
      clips: shots.map(({ id, durationTick }, i) => ({ id, shotId: id, takeId: id, assetId: uses[i]!.id,
        sourceInTick: 0, sourceOutTick: durationTick, timelineStartTick: [0, second, 6 * second][i]! })) }] };
    for (const shot of shots) run({ type: "adoptShotTake", takeId: shot.id, timeline });
    const replace = (priorTakeId: string, priorSha256: string, takeId: string, takeSha256: string, start: number) =>
      run({ type: "adoptShotTake", takeId, fixedWindow: true, windowEdit: {
        clipId: "18", priorTakeId, priorSha256, takeSha256, targetStart: start, targetEnd: 150,
        sourceApproved: true, sourceStart: 0, contact: "none", usableStart: 0, usableEnd: 150 - start, anchors: [],
      } });
    replace("18", base.sha256, "verify", verify.sha256, 0);
    const split = replace("verify", verify.sha256, "fit", fit.sha256, 60);
    const before = run({ type: "setEpisodeOverlay", episodeId: "e",
      timelineBasis: overlayTimelineBasis(compileTimeline(split.timeline)),
      document: { version: 1, clips: [{ id: "ink", assetId: ink.id, sha256: ink.sha256, kind: "still",
        timelineStartTick: second, timelineEndTick: 7 * second, sourceInTick: 0, sourceOutTick: 0,
        width: 0.5, height: 0.5, keyframes: [{ frameOffset: 0, x: 0.25, y: 0, opacity: 1 }] }] } });
    const plan = compileTimeline(before.timeline);
    expect(plan.videoSpans.map(v => v.outputFrames)).toEqual([30, 60, 90, 30]);
    expect(plan.videoSpans.slice(1, 3).map(v => v.lockedSource?.firstSample)).toEqual([0, 96_000]);
    const original = await mix("before.wav");
    expect(original.subarray(48_000 * 8, 288_000 * 8).equals(pcm(repo.resolveAssetPath(base.id)))).toBe(true);
    const windowEdit = prepareJoinWindow(before, "18", "verify", 0);
    expect(windowEdit.join?.rebindStill).toBe(true);
    const withoutV2 = structuredClone(windowEdit);
    delete withoutV2.join!.rebindStill;
    expect(() => run({ type: "adoptShotTake", takeId: "verify", fixedWindow: true, windowEdit: withoutV2 })).toThrow(/V2/);
    expect(repo.snapshot()).toEqual(before);
    const apply = () => run({ type: "adoptShotTake", takeId: "verify", fixedWindow: true, windowEdit });
    function rejectChangedBytes(operation: () => unknown) {
      const state = repo.snapshot();
      for (const asset of [base, ink]) {
        const path = repo.resolveAssetPath(asset.id), bytes = readFileSync(path), altered = Buffer.from(bytes);
        altered[altered.length - 1] = altered[altered.length - 1]! ^ 1;
        try {
          writeFileSync(path, altered);
          expect(operation).toThrow(/摘要已改变/);
          expect(repo.snapshot()).toEqual(state);
        } finally { writeFileSync(path, bytes); }
      }
    }
    rejectChangedBytes(apply);
    const after = apply();
    expect(after.revision).toBe(before.revision + 1);
    const merged = compileTimeline(after.timeline);
    expect(merged.videoSpans).toEqual([plan.videoSpans[0], expect.objectContaining({
      takeId: "verify", assetId: verify.id, outputStartFrame: 30, outputFrames: 150,
      sourceInTick: 0, sourceOutTick: 5 * second, lockedSource: expect.objectContaining({
        sha256: base.sha256, takeId: "18", sourceInTick: 0, sourceOutTick: 5 * second, firstSample: 0 }),
    }), plan.videoSpans[3]]);
    expect(after.production.takeSelections.find(v => v.shotId === "18")?.takeId).toBe("verify");
    expect(compileCurrentOverlay(after)?.clips).toEqual(compileCurrentOverlay(before)?.clips);
    expect(after.production.episodeOverlays[0]?.document).toEqual(before.production.episodeOverlays[0]?.document);
    expect(after.production.episodeOverlays[0]?.timelineBasis).toBe(overlayTimelineBasis(merged));
    expect((await mix("after.wav")).equals(original)).toBe(true);
    reopen();
    const undo = repo.undo(after.revision, randomUUID());
    expect(undo.timeline).toEqual(before.timeline);
    expect(undo.production).toEqual(before.production);
    reopen();
    const redo = () => repo.redo(undo.revision, randomUUID());
    rejectChangedBytes(redo);
    const restored = redo();
    expect(restored.timeline).toEqual(after.timeline);
    expect(restored.production).toEqual(after.production);
    reopen();
    expect(repo.snapshot()).toEqual(restored);
    expect(await repo.verifyAssets()).toEqual([]);
  } finally {
    repo.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
