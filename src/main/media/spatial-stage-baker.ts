import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { isSvgPlaceholderPath, resolveConfirmedFirstFrameTake } from "../../shared/media-selection";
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
import { spatialBakeContextDigest } from "../jobs/spatial-bake-context";

/** 3D 预演垫图在版本列表中的来源标签，便于与真实首帧区分 */
export const SPATIAL_PREVIEW_TAKE_LABEL = "[3D预演垫图] 空间走位合成帧";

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

const MAX_FRAME_BYTES = 4 * 1024 * 1024;
const MAX_TOTAL_DECODED_BYTES = 64 * 1024 * 1024;

function decodeImageDataUrl(dataUrl: string): { bytes: Buffer; ext: "png" | "jpg" | "webp" } {
  const match = /^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=\s]+)$/.exec(dataUrl.trim());
  if (!match) {
    throw new Error("无效的 3D 舞台帧图像格式（需为 PNG/JPEG/WebP DataURL）");
  }
  const rawMime = match[1]!.toLowerCase();
  const ext = rawMime === "png" ? "png" : rawMime === "webp" ? "webp" : "jpg";
  const bytes = Buffer.from(match[2]!, "base64");
  if (bytes.length < 32 || bytes.length > MAX_FRAME_BYTES) {
    throw new Error("3D 舞台单帧体积异常（单帧上限 4MB），已中止烘焙");
  }
  return { bytes, ext };
}

function hasExternalGltfUri(filePath: string): boolean {
  try {
    const raw = readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as {
      buffers?: Array<{ uri?: unknown }>;
      images?: Array<{ uri?: unknown }>;
    };
    const uris = [
      ...(parsed.buffers ?? []).map((b) => b.uri),
      ...(parsed.images ?? []).map((img) => img.uri),
    ];
    return uris.some((uri) => typeof uri === "string" && uri.trim().length > 0 && !uri.trim().startsWith("data:"));
  } catch {
    return false;
  }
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
  const contextDigest = spatialBakeContextDigest(ws, shot, parsedBlocking.data);
  if (!contextDigest) return { ok: false, message: "空间预演的场次或素材无法校验，请检查后重新烘焙。" };

  const fps = Math.max(8, Math.min(30, Math.round(payload.fps || 24)));
  const workDir = path.join(tmpdir(), `aivora-3d-bake-${randomUUID().slice(0, 10)}`);
  mkdirSync(workDir, { recursive: true });

  try {
    const firstDecoded = decodeImageDataUrl(payload.firstFrameDataUrl || payload.framesDataUrls[0]!);
    const lastDecoded = decodeImageDataUrl(
      payload.lastFrameDataUrl || payload.framesDataUrls[payload.framesDataUrls.length - 1]!,
    );
    let totalDecodedBytes = firstDecoded.bytes.length + lastDecoded.bytes.length;

    let seqExt: "png" | "jpg" | "webp" = "png";
    payload.framesDataUrls.forEach((frameUrl, idx) => {
      const decoded = decodeImageDataUrl(frameUrl);
      totalDecodedBytes += decoded.bytes.length;
      if (totalDecodedBytes > MAX_TOTAL_DECODED_BYTES) {
        throw new Error("单镜 3D 烘焙序列总数据量超出上限（64MB），请缩短时长或降低画幅后重试");
      }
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
    const latest = projects.openProject(payload.projectId);
    const latestShot = latest.shots.find((item) => item.id === payload.shotId);
    if (!latestShot || spatialBakeContextDigest(latest, latestShot, parsedBlocking.data) !== contextDigest) {
      return { ok: false, message: "烘焙期间场次、世界或素材已变化，请重新预演并烘焙。" };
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
      bakedContextDigest: contextDigest,
      updatedAt: new Date().toISOString(),
    };

    // 审计 P0-2：灰盒/深度帧不能作为首帧；只有「场景背景 + 走位合成」通道允许，
    // 且以「[3D预演垫图]」标记入库；若本镜已有确认的真实首帧，则只作为候选版本、不抢占选中。
    const allowFrameBinding = blockingBase.renderPass === "backdrop_composite";
    const bindFirstFrame = Boolean(payload.bindFirstFrameTake) && allowFrameBinding;
    const bindEndFrame = Boolean(payload.bindEndFrame) && allowFrameBinding;
    const existingFirstFrame = resolveConfirmedFirstFrameTake(shot, ws.takes);
    const hasConfirmedRasterFirstFrame = Boolean(
      existingFirstFrame && !isSvgPlaceholderPath(existingFirstFrame.mediaPath),
    );
    if (bindFirstFrame) {
      projects.importShotTakeFromPath({
        projectId: payload.projectId,
        shotId: payload.shotId,
        kind: "image",
        sourceFilePath: stagedFirst.absPath,
        preserveExistingSelection: hasConfirmedRasterFirstFrame,
        providerInfoLabel: SPATIAL_PREVIEW_TAKE_LABEL,
      });
    }

    // 审计 P0-1：仅在请求绑定参考视频时才切换到 multimodal_ref（渲染端按当前视频路由能力决定默认值）；
    // 否则 MP4 只存档在 spatialBlocking.bakedRefVideoPath，外采包仍会导出，但不改变生成模式。
    const nextMode = payload.bindReferenceVideo
      ? "multimodal_ref"
      : bindEndFrame
        ? "first_last"
        : shot.videoGenMode;
    const shouldPromoteToPaidVideo =
      (payload.bindReferenceVideo || bindEndFrame) &&
      shot.videoPlanMode !== "paid_video";

    projects.updateShot({
      projectId: payload.projectId,
      shotId: payload.shotId,
      spatialBlocking: savedBlocking,
      ...(shouldPromoteToPaidVideo ? { videoPlanMode: "paid_video" } : {}),
      ...(payload.bindReferenceVideo ? { referenceVideoPath: stagedVideo.mediaPath } : {}),
      ...(bindEndFrame ? { endFrameMediaPath: stagedLast.mediaPath } : {}),
      ...(nextMode ? { videoGenMode: nextMode } : {}),
    });

    const boundParts: string[] = [];
    if (payload.bindReferenceVideo) boundParts.push("多参考运镜视频");
    if (bindFirstFrame) {
      boundParts.push(
        hasConfirmedRasterFirstFrame ? "首帧构图候选（3D预演，保留原已选首帧）" : "首帧构图垫图（3D预演）",
      );
    }
    if (bindEndFrame) boundParts.push("目标尾帧");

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
  if (ext === ".gltf" && hasExternalGltfUri(input.sourceFilePath)) {
    return {
      ok: false,
      message: "该 .gltf 引用了外部 .bin 或贴图文件，单独导入会缺贴图/网格；请导出为单文件 .glb 或内嵌式 .gltf 后再导入。",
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
      ? `3D 网格场景 (${ext})`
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
