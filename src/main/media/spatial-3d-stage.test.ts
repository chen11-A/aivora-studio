import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { formatFlowPromptForShot } from "../../shared/performance-sheet";
import {
  applyCameraRigPreset,
  autoInferShotBlocking,
  resolveInitialSpatialBlocking,
  evaluate180AxisContinuity,
  inheritPrevShotEndBlocking,
  isSpatialBlockingBakeStale,
  mirrorCameraBackToSafeAxis,
  shouldRecommendSpatialBlocking,
} from "../../shared/spatial-auto-blocking";
import { compileShotContinuityDirectivesSection } from "../providers/cinematic-prompt-builder";
import { injectLockedReferences } from "../providers/ref-image-injector";
import { applyDirectorProposalToDb } from "../skills/director-apply-proposal";
import { buildOfflineDirectorProposal } from "../skills/director-prompt";
import { undoDirectorApplyInDb } from "../skills/director-undo-service";
import { stampDirectorProposalSnapshot } from "../skills/proposal-snapshot";
import { cleanUnreferencedAssetsInProject } from "../storage/project-maintenance";
import { ProjectStore } from "../storage/project-store";
import { exportExternalShotPack } from "./external-pack";
import { resolveAllowedMediaCorsOrigin } from "./media-protocol";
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
const openStores: ProjectStore[] = [];

afterEach(() => {
  while (openStores.length > 0) {
    try {
      openStores.pop()!.closeAll();
    } catch {
      // Ignore close errors
    }
  }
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
    openStores.push(store);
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
    expect(evaluate180AxisContinuity(b2, b1).status).toBe("consistent");
    expect(evaluate180AxisContinuity(b2, null).status).toBe("unknown");
    expect(evaluate180AxisContinuity({ ...b2, actors: b2.actors.map((actor, i) => ({ ...actor, assetId: `different-${i}` })) }, b1).status).toBe("unknown");
    const lookingAway = { ...b2, cameraStart: { ...b2.cameraStart, position: [0, 1.6, 5.5] as [number, number, number], target: [0, 1.6, 10] as [number, number, number] } };
    expect(evaluate180AxisContinuity(lookingAway, b1).status).toBe("unknown");
    const invalidCamera = { ...b2, cameraStart: { ...b2.cameraStart, target: b2.cameraStart.position } };
    expect(evaluate180AxisContinuity(invalidCamera, b1).status).toBe("unknown");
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
    expect(report.status).toBe("conflict");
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
        // 审计 P0-2：只有「场景背景 + 走位合成」通道允许绑定首/尾帧
        blocking: { ...blocking, renderPass: "backdrop_composite" },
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

    // Audit Fix 1 (F04): baking again with bindFirstFrameTake=true when a confirmed raster first frame already exists
    // MUST append a candidate take without overwriting selectedImageTakeId!
    const prevSelectedImageId = wsAfter.shots.find((s) => s.id === shotId)!.selectedImageTakeId;
    expect(prevSelectedImageId).toBeTruthy();
    const bakeAgain = await bakeShotSpatialStageToAssets({
      projects: store,
      payload: {
        projectId,
        shotId,
        blocking: { ...blocking, renderPass: "backdrop_composite" },
        fps: 16,
        framesDataUrls: [
          makeTestPngDataUrl(210, 40, 40),
          makeTestPngDataUrl(220, 60, 60),
        ],
        firstFrameDataUrl: makeTestPngDataUrl(210, 40, 40),
        lastFrameDataUrl: makeTestPngDataUrl(220, 60, 60),
        bindReferenceVideo: true,
        bindFirstFrameTake: true,
        bindEndFrame: false,
      },
    });
    expect(bakeAgain.ok).toBe(true);
    expect(bakeAgain.message).toContain("保留原已选首帧");
    const wsAfterSecondBake = bakeAgain.workspace!;
    expect(wsAfterSecondBake.shots.find((s) => s.id === shotId)!.selectedImageTakeId).toBe(prevSelectedImageId);
    const imgTakes = wsAfterSecondBake.takes.filter((t) => t.shotId === shotId && t.kind === "image");
    expect(imgTakes.length).toBeGreaterThanOrEqual(2);

    // Audit Fix 2: re-exporting external pack after removing 3D ref clears stale 空间走位参考/ while keeping 回流放入这里/
    const spatialOutDir = path.join(packRes.outputDir!, "空间走位参考");
    expect(existsSync(spatialOutDir)).toBe(true);
    expect(readdirSync(spatialOutDir).length).toBeGreaterThan(0);
    const keepDrop = path.join(packRes.outputDir!, "回流放入这里", "keep_flow_clip.mp4");
    writeFileSync(keepDrop, "keep-return", "utf8");
    store.updateShot({
      projectId,
      shotId,
      referenceVideoPath: null,
      endFrameMediaPath: null,
      spatialBlocking: null,
    });
    const wsNo3d = store.openProject(projectId);
    const packRes2 = exportExternalShotPack({
      workspace: wsNo3d,
      projectDir: wsNo3d.dirPath,
      episodeId: epId,
      targetDir: packTarget,
    });
    expect(packRes2.ok).toBe(true);
    expect(existsSync(spatialOutDir)).toBe(false);
    expect(existsSync(keepDrop)).toBe(true);
  });

  it("preserves spatialBlocking across director undo, rejects external .gltf URIs, and restricts media CORS", () => {
    const root = mkdtempSync(path.join(tmpdir(), "aivora-3d-audit-"));
    tempRoots.push(root);
    const store = new ProjectStore(path.join(root, "ws"));
    openStores.push(store);

    const created = store.createProject({ name: "3D审计回归", aspectRatio: "16:9" });
    const projectId = created.project.id;
    const epId = created.episodes[0]!.id;
    const shotId = created.shots[0]!.id;
    const sceneAsset = store.createAsset({ projectId, kind: "scene", name: "石桥", description: "石桥" });

    // Audit Fix 4a: reject non-embedded .gltf referencing external .bin
    const extGltfPath = path.join(root, "external_scene.gltf");
    writeFileSync(
      extGltfPath,
      JSON.stringify({ asset: { version: "2.0" }, buffers: [{ uri: "scene.bin", byteLength: 16 }] }),
      "utf8",
    );
    const gltfRes = importSceneSpatialWorldAsset({
      projects: store,
      projectId,
      assetId: sceneAsset.id,
      sourceFilePath: extGltfPath,
    });
    expect(gltfRes.ok).toBe(false);
    expect(gltfRes.message).toContain(".glb");
    const embedded = path.join(root, "embedded.gltf");
    writeFileSync(embedded, JSON.stringify({ asset: { version: "2.0" }, buffers: [{ uri: "data:application/octet-stream;base64,AAAAAA==", byteLength: 4 }] }));
    const embeddedResult = importSceneSpatialWorldAsset({ projects: store, projectId, assetId: sceneAsset.id, sourceFilePath: embedded });
    expect(embeddedResult.ok).toBe(true);
    expect(embeddedResult.message).toContain(".gltf");
    expect(store.openProject(projectId).assets.find((asset) => asset.id === sceneAsset.id)?.spatialWorld?.worldAssetPath).toBe(embeddedResult.worldAssetPath);

    // Audit Fix 4b: media-protocol CORS allows local renderer origins & blocks untrusted web origins
    expect(resolveAllowedMediaCorsOrigin("http://localhost:5173")).toBe("http://localhost:5173");
    expect(resolveAllowedMediaCorsOrigin("http://127.0.0.1:4173")).toBe("http://127.0.0.1:4173");
    expect(resolveAllowedMediaCorsOrigin("null")).toBe("null");
    expect(resolveAllowedMediaCorsOrigin("file://")).toBe("file://");
    expect(resolveAllowedMediaCorsOrigin("https://evil.example")).toBeNull();
    expect(resolveAllowedMediaCorsOrigin(null)).toBeNull();

    // Audit Fix 3: director undo restores spatial_blocking_json intact
    const scriptText = "第一场 · 石桥 · 外景 · 夜\n顾玄立于桥头，提刀迎风。";
    store.updateEpisode({ projectId, episodeId: epId, scriptText });
    const wsInit = store.openProject(projectId);
    const savedBlocking = autoInferShotBlocking({
      workspace: wsInit,
      shot: wsInit.shots[0]!,
      prevShot: null,
    });
    store.updateShot({ projectId, shotId, spatialBlocking: savedBlocking });

    const wsBeforeApply = store.openProject(projectId);
    const proposal = stampDirectorProposalSnapshot(
      wsBeforeApply,
      epId,
      buildOfflineDirectorProposal(wsBeforeApply.episodes[0]!.title, scriptText),
    );
    const applied = applyDirectorProposalToDb(store, { projectId, episodeId: epId, proposal });
    expect(applied.ok, applied.message).toBe(true);
    expect(applied.undoToken).toBeTruthy();

    const undone = undoDirectorApplyInDb(store, { projectId, undoToken: applied.undoToken! });
    expect(undone.ok, undone.message).toBe(true);
    const restoredShot = undone.workspace!.shots.find((s) => s.id === shotId)!;
    expect(restoredShot.spatialBlocking).not.toBeNull();
    expect(restoredShot.spatialBlocking?.terrainPreset).toBe(savedBlocking.terrainPreset);
    expect(restoredShot.spatialBlocking?.cameraStart).toEqual(savedBlocking.cameraStart);
  });

  it("supports cave/ridge/riverbank terrains, fly/sit/prone Y elevation, multi-shot relay, and 3D-guided first-frame ref injection", () => {
    const root = mkdtempSync(path.join(tmpdir(), "aivora-3d-v29-"));
    tempRoots.push(root);
    const store = new ProjectStore(path.join(root, "ws"));
    openStores.push(store);

    const created = store.createProject({ name: "帝霸3D实测", aspectRatio: "16:9" });
    const projectId = created.project.id;
    const epId = created.episodes[0]!.id;
    const sceneId = created.scenes[0]!.id;
    const shot1Id = created.shots[0]!.id;

    const liQiye = store.createAsset({ projectId, kind: "character", name: "李七夜", description: "黑衣少年" });
    const caveScene = store.createAsset({ projectId, kind: "scene", name: "仙魔洞石窟", description: "幽暗溶洞石台" });
    const ridgeScene = store.createAsset({ projectId, kind: "scene", name: "苍茫山脊崖壁", description: "悬崖山道" });
    const riverScene = store.createAsset({ projectId, kind: "scene", name: "暴雨河滩水岸", description: "卵石河岸" });

    // Materialize locked portrait & baked 3D guide files for ref-image-injector check
    const wsDir = created.dirPath;
    const charPng = path.join(wsDir, "assets", "li_qiye.png");
    const guidePng = path.join(wsDir, "assets", "spatial_guide_first.png");
    const pngBytes = Buffer.from(makeTestPngDataUrl(40, 120, 210).replace(/^data:image\/png;base64,/, ""), "base64");
    writeFileSync(charPng, pngBytes);
    writeFileSync(guidePng, pngBytes);
    store.withProjectDb(projectId, (db) => {
      db.run(`UPDATE assets SET media_path = ?, locked_ref = 1 WHERE id = ?`, "assets/li_qiye.png", liQiye.id);
      db.run(`UPDATE assets SET media_path = ?, locked_ref = 1 WHERE id = ?`, "assets/li_qiye.png", caveScene.id);
    });

    const setScene = (title: string, locationAssetId: string) => {
      store.withProjectDb(projectId, (db) => {
        db.run(`UPDATE scenes SET title = ?, location_asset_id = ? WHERE id = ?`, title, locationAssetId, sceneId);
      });
    };

    // 1. Cave + fly + dive
    setScene("仙魔洞内", caveScene.id);
    store.updateShot({
      projectId,
      shotId: shot1Id,
      characterAssetIds: [liQiye.id],
      visualPrompt: "李七夜在仙魔洞高空盘旋振翅并俯冲落向石台",
    });
    const wsCave = store.openProject(projectId);
    const bCave = autoInferShotBlocking({ workspace: wsCave, shot: wsCave.shots[0]!, prevShot: null });
    expect(bCave.terrainPreset).toBe("cave");
    expect(bCave.actors[0]!.actionPose).toBe("fly");
    expect(bCave.actors[0]!.startPos[1]).toBeGreaterThanOrEqual(2.0);
    expect(bCave.actors[0]!.endPos[1]).toBeLessThan(bCave.actors[0]!.startPos[1]);

    const crow = store.createAsset({ projectId, kind: "character", name: "阴鸦", description: "纯黑鸦羽" });
    const sketch = (visualPrompt: string, characterAssetIds: string[]) => {
      const workspace = store.openProject(projectId);
      return autoInferShotBlocking({ workspace, shot: { ...workspace.shots[0]!, visualPrompt, characterAssetIds } });
    };
    const cave = sketch(
      "左侧李七夜的身体伏地，外力先抽出魂魄，右侧阴鸦振翅并俯冲落向石台。",
      [liQiye.id, crow.id],
    );
    const body = cave.actors.find((actor) => actor.assetId === liQiye.id)!;
    const bird = cave.actors.find((actor) => actor.assetId === crow.id)!;
    expect(body.actionPose).toBe("prone");
    expect(body.startPos[1]).toBe(0);
    expect(body.endPos).toEqual(body.startPos);
    expect(bird.actionPose).toBe("fly");
    expect(bird.endPos[0]).toBeGreaterThan(0);
    expect(bird.endPos[1]).toBeLessThan(bird.startPos[1]);

    const negative = sketch("李七夜不飞掠，也不施法；李七夜身体伏地，阴鸦没有振翅。", [liQiye.id, crow.id]);
    expect(negative.actors.map(({ actionPose }) => actionPose)).toEqual(["prone", "idle"]);
    const ambiguous = sketch("外力卷起尘埃，两人尚未对撞。", [liQiye.id, crow.id]);
    expect(ambiguous.actors.every(({ startPos, endPos }) => startPos.every((value, index) => value === endPos[index]))).toBe(true);
    expect(sketch("迈步向前。", [liQiye.id]).actors[0]!.actionPose).toBe("walk");
    expect(sketch("阴鸦振翅。", [liQiye.id]).actors[0]!.actionPose).toBe("idle");
    expect(sketch("阴鸦振翅。", [crow.id]).actors[0]!.actionPose).toBe("fly");
    const aliasShot = sketch("配角甲（化名李七夜）振翅，李七夜的身体伏地。", [liQiye.id]);
    expect(aliasShot.actors[0]!.actionPose).toBe("prone");
    const manual = store.openProject(projectId);
    const manualShot = { ...manual.shots[0]!, spatialBlocking: cave, visualPrompt: "李七夜振翅。" };
    expect(resolveInitialSpatialBlocking({ workspace: manual, shot: manualShot })).toBe(cave);
    expect(sketch("李七夜只见一只鸟振翅。", [liQiye.id]).actors[0]!.actionPose).toBe("idle");

    // 2. Ridge + sit, and Riverbank + prone
    setScene("荒岭山脊", ridgeScene.id);
    store.updateShot({ projectId, shotId: shot1Id, visualPrompt: "李七夜盘坐调息，静观远山云海" });
    const wsRidge = store.openProject(projectId);
    const bRidge = autoInferShotBlocking({ workspace: wsRidge, shot: wsRidge.shots[0]!, prevShot: null });
    expect(bRidge.terrainPreset).toBe("ridge");
    expect(bRidge.actors[0]!.actionPose).toBe("sit");
    expect(bRidge.actors[0]!.startPos[1]).toBe(0);

    setScene("暴雨河滩", riverScene.id);
    store.updateShot({ projectId, shotId: shot1Id, visualPrompt: "李七夜昏迷倒地，蜷缩在湿冷鹅卵石岸边" });
    const wsRiver = store.openProject(projectId);
    const bRiver = autoInferShotBlocking({ workspace: wsRiver, shot: wsRiver.shots[0]!, prevShot: null });
    expect(bRiver.terrainPreset).toBe("riverbank");
    expect(bRiver.actors[0]!.actionPose).toBe("prone");

    // 3. Multi-shot relay: inheritPrevShotEndBlocking copies prev ending [x,y,z], yaw & same-scene lighting, keeping current camera
    const shot2 = store.createShot({ projectId, episodeId: epId, sceneId });
    store.updateShot({ projectId, shotId: shot2.id, characterAssetIds: [liQiye.id] });
    const wsRelay = store.openProject(projectId);
    const shot2Latest = wsRelay.shots.find((s) => s.id === shot2.id)!;
    const customPrev = {
      ...bCave,
      lightAzimuthDeg: -65,
      lightElevationDeg: 28,
      actors: bCave.actors.map((a) => ({
        ...a,
        endPos: [2.4, 1.8, -0.7] as [number, number, number],
        yawDeg: -120,
      })),
    };
    const shot2Init = autoInferShotBlocking({ workspace: wsRelay, shot: shot2Latest, prevShot: null });
    const inherited = inheritPrevShotEndBlocking(shot2Init, customPrev, true);
    expect(inherited.actors[0]!.startPos).toEqual([2.4, 1.8, -0.7]);
    expect(inherited.actors[0]!.yawDeg).toBe(-120);
    expect(inherited.terrainPreset).toBe("cave");
    expect(inherited.lightAzimuthDeg).toBe(-65);
    expect(inherited.cameraStart).toEqual(shot2Init.cameraStart);

    // 4. 3D composition-guided first-frame reference injection keeps locked character primary & appends 3D guide
    const wsForRef = store.openProject(projectId);
    const injected = injectLockedReferences(
      wsForRef,
      wsForRef.dirPath,
      wsForRef.shots[0]!,
      null,
      null,
      "in",
      "assets/spatial_guide_first.png",
    );
    expect(injected.primaryReferenceImagePath).toContain("li_qiye.png");
    const lastRef = injected.orderedReferenceItems[injected.orderedReferenceItems.length - 1];
    expect(lastRef?.label).toBe("3D空间构图参考");
    expect(lastRef?.mediaPath).toBe("assets/spatial_guide_first.png");
    expect(injected.finalPrompt).toContain("3D构图参考约束");
    expect(injected.finalPrompt).toContain("严禁保留灰盒白模");
  });
});
