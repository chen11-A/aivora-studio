import { mkdtemp, mkdir, rm, writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { deflateSync } from "node:zlib";
import { beforeEach, afterEach, describe, expect, it } from "vitest";
import { inspectReferenceAsset, inspectSelectedReferences, createReferenceContactSheet } from "./index";
import { fingerprint, runMedia } from "../media/process";
import { createProject, type ProjectAsset } from "../core";
import type { AssetCandidate, FilmEntity } from "../film";
import { importMedia, probeMedia } from "../media";

const tools = {
  ffmpegPath: process.env.AIVORA_FFMPEG_PATH || process.env.FFMPEG_PATH || "ffmpeg",
  ffprobePath: process.env.AIVORA_FFPROBE_PATH || process.env.FFPROBE_PATH || "ffprobe",
};
const actor: FilmEntity = { id: "actor", kind: "character", name: "甲" };

describe("real reference image alpha and provenance", () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "aivora-reference-qc-")); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  async function image(name: string, width: number, height: number, bytes: Buffer, format: "rgba" | "rgba64le" | "rgb24", jpeg = false) {
    const path = join(dir, name);
    const raw = path + ".raw";
    await writeFile(raw, bytes);
    await runMedia(tools.ffmpegPath, [
      "-v", "error", "-f", "rawvideo", "-pixel_format", format, "-video_size", `${width}x${height}`, "-i", raw,
      "-frames:v", "1", "-threads", "1", ...(format === "rgba64le" && !jpeg ? ["-pix_fmt", "rgba64be"] : []),
      "-c:v", jpeg ? "mjpeg" : "png", "-f", "image2", path,
    ]);
    return path;
  }
  async function asset(path: string, name = "参考.png"): Promise<ProjectAsset> {
    const { sha256, byteLength } = await fingerprint(path);
    return { id: sha256, sha256, byteLength, relativePath: `media/${sha256}.png`, kind: "image", name, durationTick: 0 };
  }
  function candidate(a: ProjectAsset, id = "candidate", variantId?: string): AssetCandidate {
    return { id, entityId: actor.id, assetId: a.id, role: "full-body", scriptRevision: "r", outlineId: "o",
      ...(variantId === undefined ? {} : { variantId }) };
  }

  it("counts exact RGBA8 transparent/semitransparent/opaque pixels including near-boundary alpha", async () => {
    const values = [0, 1, 127, 254, 255, 255, 0, 128];
    const bytes = Buffer.from(values.flatMap((alpha) => [90, 120, 180, alpha]));
    const path = await image("mixed.png", 4, 2, bytes, "rgba");
    const a = await asset(path);
    const result = await inspectReferenceAsset(candidate(a), a, actor, () => path, tools, { requireTransparency: true });
    expect(result.status, result.issues.join(";")).toBe("valid");
    expect(result.alpha).toEqual({ encoding: "channel", decodedBitDepth: 8, transparent: 2, semitransparent: 4, opaque: 2, total: 8, status: "mixed" });
    expect(result).toMatchObject({ width: 4, height: 2, format: "png", identityConsistency: "not-assessed", evidenceOnly: true });
  });

  it("does not quantize 16-bit alpha values 1 and 65534 into false transparent or opaque", async () => {
    const bytes = Buffer.alloc(4 * 8);
    [0, 1, 65534, 65535].forEach((alpha, index) => {
      bytes.writeUInt16LE(2000, index * 8); bytes.writeUInt16LE(3000, index * 8 + 2);
      bytes.writeUInt16LE(5000, index * 8 + 4); bytes.writeUInt16LE(alpha, index * 8 + 6);
    });
    const path = await image("16bit.png", 4, 1, bytes, "rgba64le");
    const a = await asset(path);
    const result = await inspectReferenceAsset(candidate(a), a, actor, () => path, tools);
    expect(result.status, result.issues.join(";")).toBe("valid");
    expect(result.alpha).toEqual({ encoding: "channel", decodedBitDepth: 16, transparent: 1, semitransparent: 2, opaque: 1, total: 4, status: "mixed" });
  });

  it("indexed PNG tRNS transparency is measured without claiming a direct alpha channel", async () => {
    const chunk = (type: string, data: Buffer) => {
      const content = Buffer.concat([Buffer.from(type, "ascii"), data]);
      let crc = 0xffffffff;
      for (const byte of content) {
        crc ^= byte;
        for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
      }
      const length = Buffer.alloc(4), check = Buffer.alloc(4);
      length.writeUInt32BE(data.length); check.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
      return Buffer.concat([length, content, check]);
    };
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(2, 0); ihdr.writeUInt32BE(2, 4); ihdr[8] = 8; ihdr[9] = 3;
    const file = join(dir, "palette.png");
    await writeFile(file, Buffer.concat([
      Buffer.from([137,80,78,71,13,10,26,10]), chunk("IHDR", ihdr),
      chunk("PLTE", Buffer.from([255,0,0, 0,255,0, 0,0,255])),
      chunk("tRNS", Buffer.from([0,128,255])),
      chunk("IDAT", deflateSync(Buffer.from([0,0,1, 0,2,2]))), chunk("IEND", Buffer.alloc(0)),
    ]));
    const a = await asset(file);
    const result = await inspectReferenceAsset(candidate(a), a, actor, () => file, tools);
    expect(result.status, result.issues.join(";")).toBe("valid");
    expect(result.alpha).toEqual({ encoding: "transparency-chunk", decodedBitDepth: 8, transparent: 1, semitransparent: 1, opaque: 2, total: 4, status: "mixed" });
  });

  it("opaque checkerboard is not real transparency; opaque JPEG accepted only without transparency demand", async () => {
    const checker = Buffer.from(Array.from({ length: 16 }, (_, index) => {
      const brightness = (index + Math.floor(index / 4)) % 2 ? 230 : 100; return [brightness, brightness, brightness];
    }).flat());
    const png = await image("checkerboard.png", 4, 4, checker, "rgb24");
    const a = await asset(png);
    const report = await inspectReferenceAsset(candidate(a), a, actor, () => png, tools, { requireTransparency: true });
    expect(report.alpha).toEqual({ encoding: "none", decodedBitDepth: 8, transparent: 0, semitransparent: 0, opaque: 16, total: 16, status: "opaque" });
    expect(report.status).toBe("invalid");
    expect(report.issues[0]).toContain("全部像素不透明");
    const jpeg = await image("photo.jpg", 4, 4, checker, "rgb24", true);
    const j = await asset(jpeg);
    const valid = await inspectReferenceAsset(candidate(j), j, actor, () => jpeg, tools);
    expect(valid.status, valid.issues.join(";")).toBe("valid");
    expect(valid.alpha?.opaque).toBe(16);
    expect(valid.format).toBe("jpeg");
  });

  it("fully transparent image and same-name replaced bytes are invalid, no identity claim", async () => {
    const transparent = await image("blank.png", 2, 2, Buffer.alloc(16), "rgba");
    const a = await asset(transparent);
    const report = await inspectReferenceAsset(candidate(a), a, actor, () => transparent, tools);
    expect(report.status).toBe("invalid"); expect(report.alpha?.status).toBe("fully-transparent");
    await writeFile(transparent, Buffer.alloc(a.byteLength, 5));
    const changed = await inspectReferenceAsset(candidate(a), a, actor, () => transparent, tools);
    expect(changed.status).toBe("invalid"); expect(changed.issues[0]).toContain("摘要不一致");
    expect(changed.alpha).toBeUndefined();
    const controller = new AbortController(); controller.abort();
    await expect(inspectReferenceAsset(candidate(a), a, actor, () => transparent, tools, {}, controller.signal)).rejects.toThrow("取消");
  });

  it("valid same-filename different-content variants keep distinct stable IDs and actual indexed contact sheet without modifying project", async () => {
    await mkdir(join(dir, "one")); await mkdir(join(dir, "two"));
    const p1 = await image("one/参考.png", 2, 2, Buffer.from([20,30,40,255, 20,30,40,0, 50,90,100,128, 0,0,0,255]), "rgba");
    const p2 = await image("two/参考.png", 2, 2, Buffer.from([150,30,30,255, 20,10,40,255, 50,90,100,255, 10,0,0,255]), "rgba");
    const project = join(dir, "project");
    const repo = createProject(project, { title: "参考", scriptText: "甲走过。", episodes: [{ id: "e", title: "一" }], timeline: null });
    try {
      let serial = 0;
      const run = (command: import("../core").ProjectCommand<null>) => repo.execute({
        expectedRevision: repo.snapshot().revision, operationId: `op-${serial++}`, command });
      const imported = await Promise.all([importMedia(p1, project, tools), importMedia(p2, project, tools)]);
      for (const entry of imported) {
        const { id, kind, name, relativePath, sha256, byteLength, durationTick } = entry;
        run({ type: "addAsset", asset: { id, kind, name, relativePath, sha256, byteLength, durationTick } });
      }
      const scriptRevision = repo.snapshot().film.scriptRevision;
      run({ type: "setFilmOutline", outline: { id: "o", scriptRevision, scenes: [{ id: "s", episodeId: "e", title: "一" }],
        entities: [actor], beats: [{ id: "b", sceneId: "s", kind: "action", text: "甲走过。",
          sourceStart: 0, sourceEnd: "甲走过。".length, characterIds: [actor.id] }] } });
      run({ type: "addFilmVariant", variant: { id: "winter", entityId: actor.id, scriptRevision, outlineId: "o", name: "冬装" } });
      const base = { entityId: actor.id, scriptRevision, outlineId: "o", role: "full-body" };
      run({ type: "addAssetCandidate", candidate: { ...base, id: "base", assetId: imported[0]!.id } });
      run({ type: "adoptAssetCandidate", candidateId: "base" });
      run({ type: "addAssetCandidate", candidate: { ...base, id: "winter", variantId: "winter", assetId: imported[1]!.id } });
      run({ type: "adoptAssetCandidate", candidateId: "winter" });
      const before = repo.snapshot();
      expect(before.assets[0]?.name).toBe(before.assets[1]?.name);
      expect(before.assets[0]?.sha256).not.toBe(before.assets[1]?.sha256);
      const resolve = (id: string) => repo.resolveAssetPath(id);
      const reports = await inspectSelectedReferences(before.film, before.assets, resolve, tools);
      expect(reports.map((result) => [result.candidateId, result.variantId, result.status])).toEqual([["base", undefined, "valid"], ["winter", "winter", "valid"]]);
      const sheetPath = join(dir, "contact.png");
      const sheet = await createReferenceContactSheet(reports, resolve, sheetPath, tools);
      expect(sheet).toMatchObject({ width: 640, height: 240, identityConsistency: "not-assessed", evidenceOnly: true });
      expect(sheet.tiles.map((tile) => [tile.candidateId, tile.x])).toEqual([["base", 0], ["winter", 320]]);
      expect((await probeMedia(sheetPath, tools)).image).toMatchObject({ width: 640, height: 240 });
      const firstBytes = await readFile(sheetPath);
      await expect(createReferenceContactSheet(reports, resolve, sheetPath, tools)).rejects.toThrow("已存在");
      expect(await readFile(sheetPath)).toEqual(firstBytes);
      expect(repo.snapshot()).toEqual(before);
      const edited = run({ type: "editScript", scriptText: "甲回头。" });
      expect(await inspectSelectedReferences(edited.film, edited.assets, resolve, tools)).toEqual([]);
    } finally { repo.close(); }
  }, 30_000);
});
