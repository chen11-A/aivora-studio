import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { afterEach, expect, it } from "vitest";
import { applyEndFrame } from "../storage/apply-end-frame";
import { saveContentAddressedBytes } from "../storage/cas-file";
import { retainEndFrame } from "../storage/end-frame-candidates";
import { ProjectStore } from "../storage/project-store";
import { exportExternalShotPack } from "./external-pack";
import { prepareExternalPair, writeBoundFrame } from "./external-pack-frames";
import { readExternalPackManifest } from "./external-pack-provenance";

function solidPng(rgb: [number, number, number]) {
  const chunk = (tag: string, data: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const block = Buffer.concat([Buffer.from(tag), data]);
    const checksum = Buffer.alloc(4);
    checksum.writeUInt32BE(crc32(block));
    return Buffer.concat([length, block, checksum]);
  };
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(32 * 3, Buffer.from(rgb))]);
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", Buffer.from("00000020000000200802000000", "hex")),
    chunk("IDAT", deflateSync(Buffer.concat(Array<Buffer>(32).fill(row)))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const firstPng = solidPng([25, 135, 205]);
const lastPng = solidPng([230, 176, 112]);
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const cleanups: (() => void)[] = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "aivora-double-pack-"));
  const store = new ProjectStore(join(root, "ws"));
  cleanups.push(() => { store.closeAll(); rmSync(root, { recursive: true, force: true }); });
  const ws = store.createProject({ name: "桥边", aspectRatio: "16:9" });
  const intro = ws.shots[0]!;
  const ids = { projectId: ws.project.id, episodeId: intro.episodeId };
  // Ordinary prompts without a special first-frame review. The preceding valid shot must not leave a partial pack.
  store.updateShot({ projectId: ids.projectId, shotId: intro.id, videoPlanMode: "paid_video", visualPrompt: "云层渐亮。" });
  const shotId = store.createShot({ ...ids, sceneId: intro.sceneId }).id;
  store.updateShot({ projectId: ids.projectId, shotId, videoPlanMode: "paid_video", visualPrompt: "白船驶向桥下。" });
  const source = join(root, "source.png");
  writeFileSync(source, firstPng);
  const selected = store.importShotTakeFromPath({ projectId: ids.projectId, shotId, kind: "image", sourceFilePath: source });
  const before = selected.shots.find(s => s.id === shotId)!;
  const tail = saveContentAddressedBytes(ws.dirPath, lastPng, ".png", "end_");
  store.withProjectDb(ids.projectId, db => retainEndFrame(db, shotId, tail));
  const workspace = applyEndFrame(store, { ...ids, shotId, sha: tail.mediaSha256, expectedUpdatedAt: before.updatedAt,
    previous: before.endFrameMediaPath ?? null, mode: before.videoGenMode ?? "first_frame" });
  const shot = workspace.shots.find(s => s.id === shotId)!;
  const first = workspace.takes.find(t => t.id === shot.selectedImageTakeId)!;
  const last = workspace.endFrameCandidates!.find(c => c.shotId === shotId)!;
  const targetDir = join(root, "not-created-yet");
  const save = () => exportExternalShotPack({ workspace, projectDir: ws.dirPath, episodeId: ids.episodeId, targetDir });
  const blocked = (reason: string) => {
    const result = save();
    expect(result.ok).toBe(false);
    expect(result.message).toContain(shot.title);
    expect(result.message).toContain(reason);
    expect(result.outputDir).toBeUndefined();
    expect(existsSync(targetDir)).toBe(false);
    expect(existsSync(join(ws.dirPath, ".aivora", "external-pack-runs"))).toBe(false);
  };
  return { root, store, workspace, shot, first, last, intro, save, blocked };
}

it("AUD-01 includes both adopted slots and their exact bytes after ordinary dual-frame selection", () => {
  const { save, shot } = fixture();
  expect(shot.videoGenMode).toBe("first_last");
  const result = save();
  expect(result.ok, result.message).toBe(true);
  expect(result.exportedShotsCount).toBe(2);
  expect(result.copiedFirstFramesCount).toBe(1);
  const row = readExternalPackManifest(result.outputDir!)!.shots.find(s => s.shotId === shot.id)!;
  expect(row.imageSlots).toEqual([
    { role: "first_frame", file: row.firstFrameFileName, sha256: sha(firstPng) },
    { role: "last_frame", file: expect.stringMatching(/目标尾帧\.png$/), sha256: sha(lastPng) },
  ]);
  expect(readFileSync(join(result.outputDir!, row.imageSlots![0]!.file))).toEqual(firstPng);
  expect(readFileSync(join(result.outputDir!, row.imageSlots![1]!.file))).toEqual(lastPng);
});

it.each(["首帧", "尾帧"] as const)("AUD-01 preflights %s deletion, substitution, invalid raster and same-content rejection", label => {
  const { workspace, first, last, intro, blocked } = fixture();
  const chosen = label === "首帧" ? first : last;
  const file = join(workspace.dirPath, chosen.mediaPath);
  const original = readFileSync(file);
  unlinkSync(file);
  blocked(label + "文件丢失");
  writeFileSync(file, label === "首帧" ? lastPng : firstPng);
  blocked(label + "文件内容已变化");
  const invalid = Buffer.from("not an image");
  writeFileSync(file, invalid);
  chosen.mediaSha256 = sha(invalid);
  blocked(label + "不是可用参考图");
  writeFileSync(file, original);
  chosen.mediaSha256 = sha(original);
  workspace.takes.push({ ...first, id: "other", shotId: intro.id, isSelected: false,
    mediaPath: "assets/discarded.png", mediaSha256: sha(original), rejected: true });
  blocked(label + "包含已拒绝");
});

it("AUD-01 refuses an unconfirmed or rejected first frame and missing, foreign or ambiguous end-frame evidence", () => {
  const { workspace, shot, first, last, blocked } = fixture();
  shot.selectedImageTakeId = null;
  blocked("缺少确认首图");
  shot.selectedImageTakeId = first.id;
  first.rejected = true;
  blocked("首帧已拒绝");
  first.rejected = false;
  first.mediaSha256 = null;
  blocked("首帧缺少");
  first.mediaSha256 = sha(firstPng);
  shot.endFrameMediaPath = null;
  blocked("缺少已指定的目标尾帧");
  shot.endFrameMediaPath = first.mediaPath;
  blocked("不能共用同一文件");
  shot.endFrameMediaPath = last.mediaPath;
  workspace.endFrameCandidates = undefined;
  blocked("尾帧来源摘要");
  for (const candidates of [[], [{ ...last, episodeId: "other" }], [{ ...last, shotId: "other" }],
      [last, { ...last, mediaSha256: sha(firstPng) }]]) {
    workspace.endFrameCandidates = candidates;
    blocked("尾帧来源摘要");
  }
});

it("AUD-01 requires a real locked prop in addition to both frame slots", () => {
  const { root, workspace, store, shot, first, intro, blocked, save } = fixture();
  const prop = store.createAsset({ projectId: workspace.project.id, kind: "prop", name: "小灯" });
  const rel = "assets/lamp.png", file = join(workspace.dirPath, rel);
  workspace.assets.push({ ...prop, lockedRef: true, mediaPath: rel, mediaSha256: sha(firstPng) });
  shot.propAssetIds = [prop.id];
  shot.requiredRefAssetIds = [prop.id];
  blocked("必需参考未齐");
  writeFileSync(file, lastPng);
  blocked("小灯");
  writeFileSync(file, firstPng);
  shot.assetVariantMap = { [prop.id]: "lamp-winter" };
  blocked("指定版本已丢失");
  const lamp = workspace.assets.find(a => a.id === prop.id)!;
  const variant = solidPng([77, 92, 31]);
  lamp.variants = [{ id: "lamp-winter", label: "雪中", description: "", mediaPath: "assets/winter.png",
    locked: true, mediaSha256: sha(variant), baseLookDerived: true }];
  blocked("小灯");
  writeFileSync(join(workspace.dirPath, "assets/winter.png"), variant);
  workspace.takes.push({ ...first, id: "rejected-prop", shotId: intro.id, isSelected: false,
    mediaPath: "assets/other.png", mediaSha256: sha(variant), rejected: true });
  blocked("参考素材包含已拒绝");
  workspace.takes.pop();
  const result = save();
  expect(result.ok, result.message).toBe(true);
  expect(result.outputDir).toContain(root);
  const row = readExternalPackManifest(result.outputDir!)!.shots.find(s => s.shotId === shot.id)!;
  expect(row.imageSlots).toContainEqual({ role: "prop", file: expect.any(String), sha256: sha(variant) });
});

it.each(["first", "last"] as const)("AUD-01 rechecks %s bytes before writing a preflighted frame", slot => {
  const { workspace, shot, root } = fixture();
  const pair = prepareExternalPair(workspace, shot, workspace.dirPath, [], new Set());
  if (typeof pair === "string") throw new Error(pair);
  const target = join(root, slot + ".png");
  writeFileSync(join(workspace.dirPath, pair[slot].mediaPath), slot === "first" ? lastPng : firstPng);
  expect(() => writeBoundFrame(workspace.dirPath, target, pair[slot])).toThrow("内容已变化");
  expect(existsSync(target)).toBe(false);
});
