import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createProject, openProject, type ProjectCommand, type ProjectRepository } from "./index";
import { importProjectBatch } from "../app/import-batch";
import { runMedia } from "../media/process";
import type { DirectorProposal, FilmOutline } from "../film";
import type { ShotTake } from "../production";

const tools = { ffmpegPath: process.env.AIVORA_FFMPEG_PATH || process.env.FFMPEG_PATH || "ffmpeg",
  ffprobePath: process.env.AIVORA_FFPROBE_PATH || process.env.FFPROBE_PATH || "ffprobe" };
const text = "走进房间。\n关上门。";
describe("manually reviewed multi-shot source through real SQLite and imported media", () => {
  let root: string, project: string, repo: ProjectRepository<null>, serial: number;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "aivora-group-")); project = join(root, "工程");
    repo = createProject(project, { title: "镜头组", scriptText: text, timeline: null, episodes: [{ id: "e", title: "第一集" }] });
    serial = 0;
  });
  afterEach(async () => { repo.close(); await rm(root, { recursive: true, force: true }); });
  function run(command: ProjectCommand<null>) {
    return repo.execute({ operationId: String(++serial), expectedRevision: repo.snapshot().revision, command });
  }
  async function seed() {
    const source = join(root, "双镜.mp4");
    // Two genuinely different decoded colors and a known hard cut at one second.
    await runMedia(tools.ffmpegPath, ["-v", "error", "-f", "lavfi", "-i", "color=c=red:s=32x32:r=30:d=1",
      "-f", "lavfi", "-i", "color=c=blue:s=32x32:r=30:d=1", "-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-threads", "1", "-r", "30", "-video_track_timescale", "240000", source]);
    const rgb = join(root, "cut.rgb");
    await runMedia(tools.ffmpegPath, ["-v", "error", "-i", source, "-vf", "select=between(n\\,29\\,30),scale=1:1",
      "-fps_mode", "passthrough", "-pix_fmt", "rgb24", "-f", "rawvideo", "-threads", "1", rgb]);
    const pixels = await readFile(rgb);
    expect(pixels.length).toBe(6);
    expect(pixels[0]).toBeGreaterThan(200); expect(pixels[2]).toBeLessThan(30);
    expect(pixels[3]).toBeLessThan(30); expect(pixels[5]).toBeGreaterThan(200);
    const { assets } = await importProjectBatch(repo, [source], undefined, repo.snapshot().revision, "import", tools);
    const asset = assets[0]!;
    expect(asset.durationTick).toBe(480_000);
    const split = text.indexOf("\n");
    const outline: FilmOutline = { id: "outline", scriptRevision: repo.snapshot().film.scriptRevision,
      scenes: [{ id: "s", title: "室内", episodeId: "e" }], entities: [],
      beats: [{ id: "a", kind: "action", sceneId: "s", sourceStart: 0, sourceEnd: split, text: text.slice(0, split) },
        { id: "b", kind: "action", sceneId: "s", sourceStart: split + 1, sourceEnd: text.length, text: text.slice(split + 1) }] };
    const proposal: DirectorProposal = { id: "plan", outlineId: outline.id, scriptRevision: outline.scriptRevision,
      shots: [{ id: "shot-a", sceneId: "s", title: "进门", beatIds: ["a"], referenceEntityIds: [], lines: [], durationTick: 240_000 },
        { id: "shot-b", sceneId: "s", title: "关门", beatIds: ["b"], referenceEntityIds: [], lines: [], durationTick: 240_000 }] };
    run({ type: "setFilmOutline", outline }); run({ type: "addDirectorProposal", proposal }); run({ type: "adoptDirectorProposal", proposalId: proposal.id });
    const takes: ShotTake[] = proposal.shots.map((shot, index) => ({
      id: "group-" + shot.id, assetId: asset.id, shotId: shot.id, scriptRevision: outline.scriptRevision,
      outlineId: outline.id, proposalId: proposal.id, referenceCandidateIds: [],
      sourceInTick: index * 240_000, sourceOutTick: (index + 1) * 240_000,
    }));
    return { source, asset, takes, command: { type: "registerShotGroup", groupId: "g", sourceSha256: asset.sha256, takes } as const };
  }
  it("atomic candidate association survives reopen and one undo/redo, preserves locked prior selection and original file", async () => {
    const { source, asset, takes, command } = await seed();
    const bytes = await readFile(source);
    run({ type: "addShotTake", take: { ...takes[0]!, id: "prior" } });
    run({ type: "adoptShotTake", takeId: "prior" });
    const before = run({ type: "setShotLock", shotId: takes[0]!.shotId, locked: true });
    const registered = run(command);
    expect(registered.revision).toBe(before.revision + 1);
    expect(registered.production.takes.slice(1).map((take) => take.group)).toEqual([0, 1].map(() => ({
      id: "g", sourceSha256: asset.sha256, boundarySource: "manual" })));
    expect(registered.production.takeSelections).toEqual(before.production.takeSelections);
    expect(registered.timeline).toEqual(before.timeline);
    expect(run(command).revision).toBe(registered.revision);
    repo.close(); repo = openProject(project); expect(repo.snapshot()).toEqual(registered);
    expect(() => run({ type: "adoptShotTake", takeId: takes[0]!.id })).toThrow("已锁定");
    const undo = repo.undo(repo.snapshot().revision, "undo-group");
    expect(undo.production.takes).toEqual(before.production.takes);
    const redo = repo.redo(undo.revision, "redo-group");
    expect(redo.production.takes).toEqual(registered.production.takes);
    run({ type: "editScript", scriptText: text + "！" });
    expect(() => run({ type: "adoptShotTake", takeId: takes[1]!.id })).toThrow("基准修订");
    expect(() => run({ ...command, groupId: "late", takes: takes.map((take) => ({ ...take, id: "late-" + take.id })) })).toThrow("基准修订");
    repo.close(); repo = openProject(project);
    expect(repo.snapshot().production.takes).toEqual(registered.production.takes);
    expect(await readFile(source)).toEqual(bytes);
    expect(await repo.verifyAssets()).toEqual([]);
  }, 30_000);
  it("rejects source overlaps, reversed shot order, duplicate identities, invalid duration or wrong digest atomically", async () => {
    const { asset, takes, command } = await seed();
    const before = repo.snapshot();
    const [a, b] = takes;
    for (const invalid of [
      { ...command, takes: [a!, { ...b!, sourceInTick: 232_000 }] },
      { ...command, takes: [{ ...b!, sourceInTick: 0, sourceOutTick: 240_000 }, { ...a!, sourceInTick: 240_000, sourceOutTick: 480_000 }] },
      { ...command, takes: [a!, { ...b!, shotId: a!.shotId }] },
      { ...command, takes: [a!, { ...b!, sourceOutTick: 488_000 }] },
      { ...command, sourceSha256: "0".repeat(64) },
    ]) { expect(() => run(invalid)).toThrow(); expect(repo.snapshot()).toEqual(before); }
    const path = repo.resolveAssetPath(asset.id);
    const bytes = await readFile(path);
    const corrupt = Buffer.from(bytes); corrupt[0] = corrupt[0]! ^ 1;
    await writeFile(path, corrupt);
    expect(() => run(command)).toThrow("内容已变化");
    expect(repo.snapshot()).toEqual(before);
    await writeFile(path, bytes);
    const registered = run(command);
    expect(() => run({ ...command, takes: [a!, { ...b!, id: "new-id" }] })).toThrow("已绑定");
    expect(() => run({ type: "addShotTake", take: { ...b!, id: "fake", group: registered.production.takes[0]!.group! } })).toThrow("整组登记");
    expect(repo.snapshot()).toEqual(registered);
    await writeFile(path, corrupt);
    expect(() => run({ type: "adoptShotTake", takeId: takes[1]!.id })).toThrow("内容已变化");
    expect(repo.snapshot()).toEqual(registered);
    await writeFile(path, bytes);
  }, 30_000);
});
