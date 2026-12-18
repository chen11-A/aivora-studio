import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { computeSpatialBlockingDigest, inferTerrainPresetFromScene } from "../../shared/spatial-auto-blocking";
import {
  SceneSpatialWorldSchema,
  ShotSpatialBlockingSchema,
  type BakeShotSpatialStageInput,
  type BakeShotSpatialStageResult,
  type ImportSceneSpatialWorldResult,
  type SpatialBackdropMode,
} from "../../shared/types/spatial-stage";
import { saveContentAddressedBytes, stageContentAddressedAsset } from "../storage/cas-file";
import type { ProjectStore } from "../storage/project-store";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";

const ALLOWED_WORLD_EXTS = new Set([
  ".glb",
  ".gltf",
  ".ply",
  ".splat",
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
]);

function decodeImageDataUrl(dataUrl: string): { bytes: Buffer; ext: "png" | "jpg" | "webp" } {
  const match = /^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=\s]+)$/.exec(dataUrl.trim());
  if (!match) {
    throw new Error("无效的 3D 舞台帧图像格式（需为 PNG/JPEG/WebP DataURL）");
  }
  const rawMime = match[1]!.toLowerCase();
  const ext = rawMime === "png" ? "png" : rawMime === "webp" ? "webp" : "jpg";
  const bytes = Buffer.from(match[2]!, "base64");
  if (bytes.length < 32 || bytes.length > 8 * 1024 * 1024) {
    throw new Error("3D 舞台单帧体积异常，已中止烘焙");
  }
  return { bytes, ext };
}

export async function bakeShotSpatialStageToAssets(input: {
  projects: ProjectStore;
  payload: BakeShotSpatialStageInput;
}): Promise<BakeShotSpatialStageResult> {
  const { projects, payload } = input;
  const parsedBlocking = ShotSpatialBlockingSchema.safeParse(payload.blocking);
  if (!parsedBlocking.success) {
    return {
      ok: false,
      message: `3D 空间调度参数校验未通过：${parsedBlocking.error.issues[0]?.message ?? "格式错误"}`,
    };
  }
  if (!Array.isArray(payload.framesDataUrls) || payload.framesDataUrls.length < 2) {
    return { ok: false, message: "至少需要 2 帧以上 3D 舞台序列才能合成运镜参考视频" };
  }
  if (payload.framesDataUrls.length > 480) {
    return { ok: false, message: "单镜 3D 烘焙帧数超出上限（最多 480 帧）" };
  }

  const ff = await probeFfmpegStatus();
  if (!ff.available || !ff.ffmpegPath) {
    return { ok: false, message: ff.message || "未检测到 FFmpeg，无法编码 3D 运镜参考视频" };
  }

  const ws = projects.openProject(payload.projectId);
  const shot = ws.shots.find((s) => s.id === payload.shotId);
  if (!shot) {
    return { ok: false, message: "找不到目标镜头" };
  }

  const fps = Math.max(8, Math.min(30, Math.round(payload.fps || 24)));
  const workDir = path.join(tmpdir(), `aivora-3d-bake-${randomUUID().slice(0, 10)}`);
  mkdirSync(workDir, { recursive: true });

  try {
    const firstDecoded = decodeImageDataUrl(payload.firstFrameDataUrl || payload.framesDataUrls[0]!);
    const lastDecoded = decodeImageDataUrl(
      payload.lastFrameDataUrl || payload.framesDataUrls[payload.framesDataUrls.length - 1]!,
    );

    let seqExt: "png" | "jpg" | "webp" = "png";
    payload.framesDataUrls.forEach((frameUrl, idx) => {
      const decoded = decodeImageDataUrl(frameUrl);
      if (idx === 0) seqExt = decoded.ext;
      const framePath = path.join(workDir, `frame_${String(idx).padStart(4, "0")}.${seqExt}`);
      writeFileSync(framePath, decoded.bytes);
    });

    const outMp4 = path.join(workDir, "spatial_blockout.mp4");
    await runMediaBinary(
      ff.ffmpegPath,
      [
        "-hide_banner",
        "-nostdin",
        "-y",
        "-framerate",
        String(fps),
        "-i",
        path.join(workDir, `frame_%04d.${seqExt}`),
        "-vf",
        "scale=trunc(iw/2)*2:trunc(ih/2)*2,setsar=1",
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-crf",
        "20",
        "-pix_fmt",
        "yuv420p",
        "-movflags",
        "+faststart",
        outMp4,
      ],
      { timeoutMs: 45_000 },
    );

    if (!existsSync(outMp4)) {
      return { ok: false, message: "FFmpeg 未生成有效的 3D 运镜 MP4 文件" };
    }

    const stagedVideo = stageContentAddressedAsset({
      projectDir: ws.dirPath,
      sourceFilePath: outMp4,
      allowedExts: new Set([".mp4"]),
      prefix: "spatial3d_",
    });
    const stagedFirst = saveContentAddressedBytes(
      ws.dirPath,
      firstDecoded.bytes,
      firstDecoded.ext,
      "spatial3d_first_",
    );
    const stagedLast = saveContentAddressedBytes(
      ws.dirPath,
      lastDecoded.bytes,
      lastDecoded.ext,
      "spatial3d_last_",
    );

    const blockingBase = parsedBlocking.data;
    const bakedDigest = computeSpatialBlockingDigest(blockingBase);
    const savedBlocking = {
      ...blockingBase,
      bakedRefVideoPath: stagedVideo.mediaPath,
      bakedFirstFramePath: stagedFirst.mediaPath,
      bakedLastFramePath: stagedLast.mediaPath,
      bakedDigest,
      updatedAt: new Date().toISOString(),
    };

    if (payload.bindFirstFrameTake) {
      projects.importShotTakeFromPath({
        projectId: payload.projectId,
        shotId: payload.shotId,
        kind: "image",
        sourceFilePath: stagedFirst.absPath,
      });
    }

    const nextMode = payload.bindReferenceVideo
      ? "multimodal_ref"
      : payload.bindEndFrame
        ? "first_last"
        : shot.videoGenMode;
    const shouldPromoteToPaidVideo =
      (payload.bindReferenceVideo || payload.bindEndFrame) &&
      shot.videoPlanMode !== "paid_video";

    projects.updateShot({
      projectId: payload.projectId,
      shotId: payload.shotId,
      spatialBlocking: savedBlocking,
      ...(shouldPromoteToPaidVideo ? { videoPlanMode: "paid_video" } : {}),
      ...(payload.bindReferenceVideo ? { referenceVideoPath: stagedVideo.mediaPath } : {}),
      ...(payload.bindEndFrame ? { endFrameMediaPath: stagedLast.mediaPath } : {}),
      ...(nextMode ? { videoGenMode: nextMode } : {}),
    });

    const boundParts: string[] = [];
    if (payload.bindReferenceVideo) boundParts.push("多参考运镜视频");
    if (payload.bindFirstFrameTake) boundParts.push("首帧构图垫图");
    if (payload.bindEndFrame) boundParts.push("目标尾帧");

    return {
      ok: true,
      bakedRefVideoPath: stagedVideo.mediaPath,
      bakedFirstFramePath: stagedFirst.mediaPath,
      bakedLastFramePath: stagedLast.mediaPath,
      workspace: projects.openProject(payload.projectId),
      message:
        boundParts.length > 0
          ? `已烘焙 3D 空间调度并绑定：${boundParts.join(" + ")}`
          : "已烘焙并保存本镜 3D 空间机位与走位方案",
    };
  } catch (err) {
    return {
      ok: false,
      message: `烘焙 3D 空间参考失败：${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    try {
      rmSync(workDir, { recursive: true, force: true });
    } catch {
      // Ignore temp cleanup failure
    }
  }
}

export function importSceneSpatialWorldAsset(input: {
  projects: ProjectStore;
  projectId: string;
  assetId: string;
  sourceFilePath: string;
}): ImportSceneSpatialWorldResult {
  const ws = input.projects.openProject(input.projectId);
  const asset = ws.assets.find((a) => a.id === input.assetId);
  if (!asset || asset.kind !== "scene") {
    return { ok: false, message: "只能为「场景」资产绑定 3D 空间世界文件" };
  }
  const ext = path.extname(input.sourceFilePath).toLowerCase();
  if (!ALLOWED_WORLD_EXTS.has(ext)) {
    return {
      ok: false,
      message: "不支持的 3D 场景文件格式（支持 .glb / .gltf / .ply / .splat 或深度图 .png/.jpg/.webp）",
    };
  }
  const staged = stageContentAddressedAsset({
    projectDir: ws.dirPath,
    sourceFilePath: input.sourceFilePath,
    allowedExts: ALLOWED_WORLD_EXTS,
    prefix: "spatialworld_",
  });

  let backdropMode: SpatialBackdropMode = "depth_mesh";
  if (ext === ".glb" || ext === ".gltf") backdropMode = "glb_model";
  else if (ext === ".ply" || ext === ".splat") backdropMode = "gaussian_splat";

  const prevWorld = asset.spatialWorld ?? SceneSpatialWorldSchema.parse({
    terrainPreset: inferTerrainPresetFromScene(null, asset),
  });
  input.projects.updateAsset({
    projectId: input.projectId,
    assetId: input.assetId,
    spatialWorld: {
      ...prevWorld,
      backdropMode,
      worldAssetPath: staged.mediaPath,
      updatedAt: new Date().toISOString(),
    },
  });

  const modeName =
    backdropMode === "glb_model"
      ? "3D 网格场景 (.glb)"
      : backdropMode === "gaussian_splat"
        ? "3DGS 高斯点云场景"
        : "2.5D 深度立体浮雕图";
  return {
    ok: true,
    worldAssetPath: staged.mediaPath,
    backdropMode,
    workspace: input.projects.openProject(input.projectId),
    message: `已导入「${asset.name}」的 ${modeName}，分镜 3D 沙盘将直接加载该三维空间`,
  };
}
