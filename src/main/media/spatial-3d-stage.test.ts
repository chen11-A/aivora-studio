import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { formatFlowPromptForShot } from "../../shared/performance-sheet";
import {
  applyCameraRigPreset,
  autoInferShotBlocking,
  evaluate180AxisContinuity,
  isSpatialBlockingBakeStale,
  mirrorCameraBackToSafeAxis,
  shouldRecommendSpatialBlocking,
} from "../../shared/spatial-auto-blocking";
import { compileShotContinuityDirectivesSection } from "../providers/cinematic-prompt-builder";
import { cleanUnreferencedAssetsInProject } from "../storage/project-maintenance";
import { ProjectStore } from "../storage/project-store";
import { exportExternalShotPack } from "./external-pack";
import { probeFileDurationSec } from "./motion-filters";
import {
  bakeShotSpatialStageToAssets,
  importSceneSpatialWorldAsset,
} from "./spatial-stage-baker";

// Valid 64x36 solid PNG data URL generator using pure Node zlib (zero external deps)
import { deflateSync } from "node:zlib";

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i]!;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function makeTestPngDataUrl(r: number, g: number, b: number, width = 160, height = 90): string {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const rowLen = 1 + width * 3;
  const raw = Buffer.alloc(rowLen * height);
  for (let y = 0; y < height; y += 1) {
    const base = y * rowLen;
    raw[base] = 0;
    for (let x = 0; x < width; x += 1) {
      raw[base + 1 + x * 3] = r;
      raw[base + 2 + x * 3] = g;
      raw[base + 3 + x * 3] = b;
    }
  }
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
  return `data:image/png;base64,${png.toString("base64")}`;
}

const tempRoots: string[] = [];

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore Windows/temp cleanup races
    }
  }
});

describe("3D Spatial Stage (Route 1 Auto-Blocking + 180° Axis Guard + Route 2 World & FFmpeg Baker)", () => {
  it("infers bridge terrain, duel poses/props, preserves left-right continuity, and catches + fixes 180° axis flips", () => {
    const root = mkdtempSync(path.join(tmpdir(), "aivora-3d-axis-"));
    tempRoots.push(root);
    const store = new ProjectStore(root);
    const ws0 = store.createProject({ name: "断桥试剑3D", aspectRatio: "16:9" });
    const projectId = ws0.project.id;
    const epId = ws0.episodes[0]!.id;
    const scId = ws0.scenes[0]!.id;

    const guxuan = store.createAsset({
      projectId,
      kind: "character",
      name: "顾玄",
      description: "青衣修士，掐诀施法",
    });
    const shenqing = store.createAsset({
      projectId,
      kind: "character",
      name: "沈清",
      description: "白衣剑修，手持长剑",
    });
    const bridge = store.createAsset({
      projectId,
      kind: "scene",
      name: "月下断桥",
      description: "雾夜石拱断桥，桥下寒江",
      lightingNotes: "主光从左后上方冷月斜照",
    });

    store.withProjectDb(projectId, (db) => {
      db.run(
        `UPDATE scenes SET title = '第一场 · 月下断桥', location_asset_id = ? WHERE id = ?`,
        bridge.id,
        scId,
      );
    });

    const shot1 = ws0.shots[0]!;
    store.updateShot({
      projectId,
      shotId: shot1.id,
      title: "镜 01 · 断桥对峙",
      scale: "全景",
      cameraMove: "缓推",
      visualPrompt: "月下断桥之上，左侧顾玄掐诀施法，右侧沈清持剑而立。",
      characterAssetIds: [shenqing.id, guxuan.id], // Intentionally reversed array order to verify prompt cue sorting!
    });

    const shot2 = store.createShot({ projectId, episodeId: epId, sceneId: scId });
    store.updateShot({
      projectId,
      shotId: shot2.id,
      title: "镜 02 · 桥心对撞",
      scale: "中景",
      cameraMove: "跟拍",
      visualPrompt: "顾玄与沈清同时冲向桥心挥剑对撞，灵力激荡。",
      characterAssetIds: [guxuan.id, shenqing.id],
    });

    const ws = store.openProject(projectId);
    const s1 = ws.shots.find((s) => s.id === shot1.id)!;
    const s2 = ws.shots.find((s) => s.id === shot2.id)!;

    expect(shouldRecommendSpatialBlocking(s1, ws.assets)).toBe(true);

    const b1 = autoInferShotBlocking({ workspace: ws, shot: s1, prevShot: null });
    expect(b1.terrainPreset).toBe("bridge");
    expect(b1.actors).toHaveLength(2);
    expect(b1.actors[0]!.label).toBe("顾玄");
    expect(b1.actors[1]!.label).toBe("沈清");
    expect(b1.actors[0]!.startPos[0]).toBeLessThan(0);
    expect(b1.actors[1]!.startPos[0]).toBeGreaterThan(0);
    expect(b1.actors[0]!.actionPose).toBe("cast_spell");
    expect(b1.actors[1]!.propKind).toBe("sword");

    const b2 = autoInferShotBlocking({
      workspace: ws,
      shot: s2,
      prevShot: { ...s1, spatialBlocking: b1 },
    });
    expect(evaluate180AxisContinuity(b2, b1).violated).toBe(false);
    // Converging duel moves both actors closer toward x = 0
    expect(Math.abs(b2.actors[0]!.endPos[0])).toBeLessThan(Math.abs(b2.actors[0]!.startPos[0]));
    expect(Math.abs(b2.actors[1]!.endPos[0])).toBeLessThan(Math.abs(b2.actors[1]!.startPos[0]));

    // Both OTS presets stay on the legal side of the 180-degree line
    const otsL = applyCameraRigPreset(b2, "ots_left_to_right");
    const otsR = applyCameraRigPreset(b2, "ots_right_to_left");
    expect(evaluate180AxisContinuity(otsL, b1).violated).toBe(false);
    expect(evaluate180AxisContinuity(otsR, b1).violated).toBe(false);

    // Crossing the 180-degree line to z = -5.5 flips left/right screen order and triggers violation
    const crossed = {
      ...b2,
      cameraStart: { position: [0, 1.6, -5.5] as [number, number, number], target: [0, 1.3, 0] as [number, number, number], fovDeg: 45 },
      cameraEnd: { position: [0, 1.6, -5.0] as [number, number, number], target: [0, 1.3, 0] as [number, number, number], fovDeg: 45 },
    };
    const report = evaluate180AxisContinuity(crossed, b1);
    expect(report.violated).toBe(true);
    expect(report.prevOrderLabel).toContain("左：顾玄");
    expect(report.currentOrderLabel).toContain("左：沈清");

    // 1-click mirror fix restores safe 180-degree axis order
    const repaired = mirrorCameraBackToSafeAxis(crossed, b1);
    expect(repaired.cameraStart.position[2]).toBeGreaterThan(0);
    expect(evaluate180AxisContinuity(repaired, b1).violated).toBe(false);
  });

  it("bakes H.264 MP4 via FFmpeg, injects spatial prompt anchors, exports external pack guides, and survives asset GC", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "aivora-3d-bake-"));
    tempRoots.push(root);
    const store = new ProjectStore(root);
    const ws0 = store.createProject({ name: "渡口与断桥3D实测", aspectRatio: "16:9" });
    const projectId = ws0.project.id;
    const epId = ws0.episodes[0]!.id;
    const shotId = ws0.shots[0]!.id;

    const guxuan = store.createAsset({ projectId, kind: "character", name: "顾玄", description: "青衣修士" });
    const shenqing = store.createAsset({ projectId, kind: "character", name: "沈清", description: "白衣剑修" });
    const pier = store.createAsset({ projectId, kind: "scene", name: "露天码头", description: "雨夜木栈桥" });

    // Import a .splat 3DGS world file onto the scene asset + save a camera bookmark
    const splatFile = path.join(root, "open_pier.splat");
    writeFileSync(splatFile, Buffer.alloc(32 * 16, 1));
    const worldRes = importSceneSpatialWorldAsset({
      projects: store,
      projectId,
      assetId: pier.id,
      sourceFilePath: splatFile,
    });
    expect(worldRes.ok).toBe(true);
    expect(worldRes.backdropMode).toBe("gaussian_splat");

    store.updateShot({
      projectId,
      shotId,
      title: "镜 01 · 栈桥交锋",
      videoPlanMode: "paid_video",
      visualPrompt: "露天码头上顾玄与沈清对峙",
      characterAssetIds: [guxuan.id, shenqing.id],
    });

    const wsBefore = store.openProject(projectId);
    const blocking = autoInferShotBlocking({
      workspace: wsBefore,
      shot: wsBefore.shots[0]!,
      prevShot: null,
    });

    const frames = Array.from({ length: 16 }, (_, idx) =>
      makeTestPngDataUrl(20 + idx * 8, 50 + idx * 4, 120),
    );
    const bakeRes = await bakeShotSpatialStageToAssets({
      projects: store,
      payload: {
        projectId,
        shotId,
        blocking,
        fps: 16,
        framesDataUrls: frames,
        firstFrameDataUrl: frames[0]!,
        lastFrameDataUrl: frames[frames.length - 1]!,
        bindReferenceVideo: true,
        bindFirstFrameTake: true,
        bindEndFrame: true,
      },
    });

    expect(bakeRes.ok).toBe(true);
    expect(bakeRes.bakedRefVideoPath).toMatch(/^assets\/spatial3d_[0-9a-f]{16}\.mp4$/);
    const wsAfter = bakeRes.workspace!;
    const updatedShot = wsAfter.shots.find((s) => s.id === shotId)!;

    expect(updatedShot.videoGenMode).toBe("multimodal_ref");
    expect(updatedShot.referenceVideoPath).toBe(bakeRes.bakedRefVideoPath);
    expect(updatedShot.endFrameMediaPath).toBe(bakeRes.bakedLastFramePath);
    expect(isSpatialBlockingBakeStale(updatedShot.spatialBlocking)).toBe(false);

    const mp4Abs = path.join(wsAfter.dirPath, bakeRes.bakedRefVideoPath!);
    expect(existsSync(mp4Abs)).toBe(true);
    const dur = await probeFileDurationSec(mp4Abs, "video");
    expect(dur).not.toBeNull();
    expect(dur!).toBeGreaterThanOrEqual(0.8);

    // Verify prompt compilers include the 3D spatial lock anchor
    const flowPrompt = formatFlowPromptForShot({ workspace: wsAfter, shot: updatedShot });
    expect(flowPrompt.prompt).toContain("3D空间与轴线锁定");
    expect(flowPrompt.prompt).toContain("画面左侧固定为顾玄");
    expect(flowPrompt.prompt).toContain("画面右侧固定为沈清");

    const apiContinuity = compileShotContinuityDirectivesSection({
      workspace: wsAfter,
      shot: updatedShot,
    });
    expect(apiContinuity.block).toContain("3D空间与轴线锁定");

    // Verify External Shot Pack exports `空间走位参考/` MP4 & end-frame
    const packTarget = path.join(root, "pack_out");
    const packRes = exportExternalShotPack({
      workspace: wsAfter,
      projectDir: wsAfter.dirPath,
      episodeId: epId,
      targetDir: packTarget,
    });
    expect(packRes.ok).toBe(true);
    const mdText = readFileSync(path.join(packRes.outputDir!, "提示词总表.md"), "utf8");
    expect(mdText).toContain("空间走位参考/");
    expect(mdText).toContain("_3D空间参考.mp4");

    // Verify unreferenced asset cleaner preserves baked 3D files and .splat world file
    store.withProjectDb(projectId, (db, dir) => {
      cleanUnreferencedAssetsInProject(dir, db);
    });
    expect(existsSync(mp4Abs)).toBe(true);
    expect(existsSync(path.join(wsAfter.dirPath, worldRes.worldAssetPath!))).toBe(true);
  });
});
