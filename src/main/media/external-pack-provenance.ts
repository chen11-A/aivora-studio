import type { LockedReferenceMediaItem } from "../../shared/types/jobs";
import { injectLockedReferences } from "../providers/ref-image-injector";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { resolveConfirmedFirstFrameTake, resolveShotTrimWindow } from "../../shared/media-selection";
import { formatFlowPromptForShot } from "../../shared/performance-sheet";
import { resolveShotSceneAsset } from "../../shared/prompt-compiler";
import type { ProjectWorkspace, Shot } from "../../shared/types/domain";
import { sha256FileSyncChunked } from "../storage/cas-file";
import { resolveConfinedMediaPath } from "./media-protocol";

/**
 * Extracts a 1-based shot index from common external export / web download filenames:
 * - `01.mp4`, `01_v2.mp4`, `01-林晚.mp4`
 * - `镜01.mp4`, `镜头 02_flow.mp4`, `shot03.mp4`, `shot_4_v2.mp4`, `ep1_05.mp4`
 */
export function parseShotIndexFromFilename(fileName: string): number | null {
  const base = path.basename(fileName, path.extname(fileName)).trim();
  const patterns: RegExp[] = [
    /^(\d{1,3})(?:[_\-\s.]|$)/i,
    /^(?:镜头?|shot|scene|sc|clip)[_\-\s]*0*(\d{1,3})(?:[_\-\s.]|$)/i,
    /^ep\d+[_\-\s]+(?:shot|镜)?0*(\d{1,3})(?:[_\-\s.]|$)/i,
  ];
  for (const re of patterns) {
    const match = base.match(re);
    if (match?.[1]) {
      const idx = Number.parseInt(match[1], 10);
      if (Number.isFinite(idx) && idx >= 1) return idx;
    }
  }
  return null;
}

export type ExternalPackProvenanceState =
  | "planned"
  | "verified_sent"
  | "self_reported"
  | "unknown";

type PackSlot = { file: string; role: string; sha256: string };
export type ExternalPackManifestShot = {
  imageSlots?: PackSlot[];
  index: number;
  shotId: string;
  title: string;
  shotDigest: string;
  finalPromptSha256: string;
  finalPrompt?: string;
  firstFrameSha256: string | null;
  firstFrameFileName: string | null;
  referenceAssetShas: string[];
};

export type ExternalPackManifest = {
  schemaVersion: "aivora-external-pack/2.0";
  exportRunId: string;
  packVersion: string;
  projectId: string;
  projectName: string;
  episodeId: string;
  episodeTitle: string;
  provenanceState: ExternalPackProvenanceState;
  exportedAt: string;
  shots: ExternalPackManifestShot[];
};

export type ProvenanceMatchDecision = {
  filePath: string;
  fileName: string;
  status: "matched" | "manual_review" | "unmatched";
  matchedShotId: string | null;
  provenanceState: ExternalPackProvenanceState;
  reason: string;
};

function sha256Hex(raw: string | Buffer): string {
  return createHash("sha256").update(raw).digest("hex");
}

function resolveFirstFrameSha(
  shot: Shot,
  workspace?: ProjectWorkspace,
  projectDir?: string,
): string | null {
  if (!workspace) return shot.selectedImageTakeId ?? null;
  const take = resolveConfirmedFirstFrameTake(shot, workspace.takes);
  if (!take) return null;
  const baseDir = projectDir ?? workspace.dirPath;
  if (baseDir) {
    const abs = resolveConfinedMediaPath(baseDir, take.mediaPath);
    if (abs && existsSync(abs)) {
      try {
        return sha256FileSyncChunked(abs);
      } catch {
        // Fallback to take id + path below
      }
    }
  }
  return `unavailable:${take.id}:${take.mediaPath}`;
}

function collectReferenceAssetShas(shot: Shot, workspace?: ProjectWorkspace): string[] {
  if (!workspace) return [...shot.characterAssetIds].sort();
  const locAsset = resolveShotSceneAsset(workspace, shot);
  const ids = [
    ...shot.characterAssetIds,
    ...(locAsset ? [locAsset.id] : []),
    ...(shot.propAssetIds ?? []),
  ];
  const uniqueIds = Array.from(new Set(ids)).sort();
  return uniqueIds.map((id) => {
    const asset = workspace.assets.find((a) => a.id === id);
    if (!asset) return id;
    return `${asset.id}:${asset.name}:${asset.mediaSha256 ?? asset.mediaPath ?? ""}`;
  });
}

export function buildShotPackEvidence(
  shot: Shot,
  opts?: { workspace?: ProjectWorkspace; projectDir?: string; firstFrameFileName?: string | null; finalFlowPrompt?: string; referenceItems?: LockedReferenceMediaItem[] },
): {
  shotDigest: string;
  finalPrompt: string;
  finalPromptSha256: string;
  firstFrameSha256: string | null;
  firstFrameFileName: string | null;
  referenceAssetShas: string[];
} {
  const win = resolveShotTrimWindow(shot);
  const finalPrompt = opts?.finalFlowPrompt ?? (opts?.workspace
    ? formatFlowPromptForShot({ workspace: opts.workspace, shot, mode: "auto" }).prompt
    : shot.visualPrompt.trim());
  const finalPromptSha256 = sha256Hex(finalPrompt).slice(0, 16);
  const firstFrameSha256 = resolveFirstFrameSha(shot, opts?.workspace, opts?.projectDir);
  const referenceAssetShas = collectReferenceAssetShas(shot, opts?.workspace);
  // Keep the legacy asset metadata and bind the actual ordered raster slots too.
  // A new wardrobe image can replace the bytes at the same path without changing the base asset.
  const items = opts?.referenceItems ?? (opts?.workspace
    ? injectLockedReferences(opts.workspace, opts.projectDir ?? opts.workspace.dirPath, shot).orderedReferenceItems
    : []);
  for (const item of items) {
    referenceAssetShas.push(JSON.stringify([item.assetId, item.role, item.label, item.mediaSha256]));
  }

  const shotDigest = sha256Hex(
    JSON.stringify({
      id: shot.id,
      title: shot.title,
      scale: shot.scale,
      cameraMove: shot.cameraMove,
      durationSec: win.effectiveDurationSec,
      trimInSec: win.trimInSec,
      trimOutSec: win.trimOutSec,
      visualPrompt: shot.visualPrompt,
      performanceSheet: shot.performanceSheet ?? null,
      finalPromptSha256,
      firstFrameSha256,
      inputMode: shot.videoGenMode ?? "first_frame",
      endFrameMediaPath: shot.endFrameMediaPath ?? null,
      referenceVideoPath: shot.referenceVideoPath ?? null,
      referenceAssetShas,
    }),
  ).slice(0, 16);

  return {
    shotDigest,
    finalPrompt,
    finalPromptSha256,
    firstFrameSha256,
    firstFrameFileName: opts?.firstFrameFileName ?? null,
    referenceAssetShas,
  };
}

export function computeShotPackDigest(
  shot: Shot,
  opts?: { workspace?: ProjectWorkspace; projectDir?: string },
): string {
  return buildShotPackEvidence(shot, opts).shotDigest;
}

export function writeExternalPackManifest(input: {
  packDir: string;
  projectDir?: string;
  workspace: ProjectWorkspace;
  episodeId: string;
  provenanceState?: ExternalPackProvenanceState;
  firstFrameFilesByShotId?: Record<string, string | null>;
  referenceItemsByShot?: ReadonlyMap<string, LockedReferenceMediaItem[]>;
  filesByShot?: ReadonlyMap<string, PackSlot[]>;
  flowPromptsByShotId?: ReadonlyMap<string, string>;
  includedShotIds?: ReadonlyArray<string>;
}): ExternalPackManifest {
  const episode = input.workspace.episodes.find((e) => e.id === input.episodeId);
  if (!episode) throw new Error("找不到分集");
  const epShots = input.workspace.shots
    .filter((s) => s.episodeId === input.episodeId)
    .sort((a, b) => a.orderIndex - b.orderIndex);
  const includedSet = input.includedShotIds ? new Set(input.includedShotIds) : null;

  const projectDir = input.projectDir ?? input.workspace.dirPath;
  const shots: ExternalPackManifestShot[] = epShots
    .map((s, idx) => ({ shot: s, index: idx + 1 }))
    .filter((entry) => !includedSet || includedSet.has(entry.shot.id))
    .map(({ shot: s, index }) => {
      const ev = buildShotPackEvidence(s, {
        workspace: input.workspace,
        projectDir,
        referenceItems: input.referenceItemsByShot?.get(s.id),
        finalFlowPrompt: input.flowPromptsByShotId?.get(s.id),
        firstFrameFileName: input.firstFrameFilesByShotId?.[s.id] ?? null,
      });
      const imageSlots: PackSlot[] = [];
      if (ev.firstFrameFileName && ev.firstFrameSha256)
        imageSlots.push({ role: "first_frame", file: ev.firstFrameFileName, sha256: ev.firstFrameSha256 });
      imageSlots.push(...(input.filesByShot?.get(s.id) ?? []));
      if (input.filesByShot && (!slotsCurrent(input.packDir, imageSlots) ||
          (ev.firstFrameFileName && imageSlots[0]?.role !== "first_frame")))
        throw new Error("整集包首帧或参考图已变化，未完成打包。");
      return {
        ...(input.filesByShot ? { imageSlots } : {}),
        index,
        shotId: s.id,
        title: s.title,
        shotDigest: ev.shotDigest,
        finalPromptSha256: ev.finalPromptSha256,
        finalPrompt: ev.finalPrompt,
        firstFrameSha256: ev.firstFrameSha256,
        firstFrameFileName: ev.firstFrameFileName,
        referenceAssetShas: ev.referenceAssetShas,
      };
    });
  const exportRunId = `ext_${Date.now().toString(36)}_${randomUUID().replaceAll("-", "").slice(0, 8)}`;
  const packVersion = sha256Hex(
    JSON.stringify({
      projectId: input.workspace.project.id,
      episodeId: episode.id,
      shots: shots.map((s) => `${s.index}:${s.shotId}:${s.shotDigest}`),
    }),
  ).slice(0, 16);

  const manifest: ExternalPackManifest = {
    schemaVersion: "aivora-external-pack/2.0",
    exportRunId,
    packVersion,
    projectId: input.workspace.project.id,
    projectName: input.workspace.project.name,
    episodeId: episode.id,
    episodeTitle: episode.title,
    provenanceState: input.provenanceState ?? "planned",
    exportedAt: new Date().toISOString(),
    shots,
  };
  const serialized = JSON.stringify(manifest, null, 2);
  writeFileSync(path.join(input.packDir, "pack-manifest.json"), serialized, "utf8");

  // Also persist an independent immutable record per export run inside the project directory
  if (projectDir && existsSync(projectDir)) {
    try {
      const runsDir = path.join(projectDir, ".aivora", "external-pack-runs");
      mkdirSync(runsDir, { recursive: true });
      writeFileSync(path.join(runsDir, `${exportRunId}.json`), serialized, "utf8");
    } catch {
      // Non-fatal if projectDir is read-only
    }
  }
  return manifest;
}

function slotsCurrent(dir: string, slots: PackSlot[]) {
  try {
    return Array.isArray(slots) && slots.every(item => {
      if (typeof item.file !== "string" || !/^(首帧图|参考资产|空间走位参考)\/[^/\\:]+$/u.test(item.file)) return false;
      const target = path.join(dir, item.file);
      return !lstatSync(path.dirname(target)).isSymbolicLink() && lstatSync(target).isFile() &&
        sha256FileSyncChunked(target) === item.sha256;
    });
  } catch { return false; }
}

function matchesExportRecord(workspace: ProjectWorkspace, pack: ExternalPackManifest) {
  if (!/^ext_[a-z0-9]+_[a-f0-9]{8}$/.test(pack.exportRunId)) return false;
  try {
    const file = path.join(workspace.dirPath, ".aivora", "external-pack-runs", pack.exportRunId + ".json");
    return lstatSync(file).isFile() && lstatSync(file).size <= 16 * 1024 * 1024 &&
      readFileSync(file, "utf8") === JSON.stringify(pack, null, 2);
  } catch { return false; }
}

function sameSpatialSource(ws: ProjectWorkspace, shot: Shot, slots: PackSlot[]) {
  const video = shot.videoGenMode === "multimodal_ref" ? shot.referenceVideoPath : null;
  const last = shot.videoGenMode === "first_last" ? shot.endFrameMediaPath : null;
  const slot = slots.find(item => item.role === "last_frame" || item.role === "local_motion_video");
  if (!last && !video) return !slot;
  try {
    const file = resolveConfinedMediaPath(ws.dirPath, (video || last)!);
    return !!file && slot?.role === (video ? "local_motion_video" : "last_frame") && sha256FileSyncChunked(file) === slot.sha256;
  } catch { return false; }
}

export function readExternalPackManifest(folderDir: string): ExternalPackManifest | null {
  const candidates = [
    path.join(folderDir, "pack-manifest.json"),
    path.join(path.dirname(folderDir), "pack-manifest.json"),
  ];
  for (const fp of candidates) {
    if (!existsSync(fp)) continue;
    try {
      if (!lstatSync(fp).isFile() || lstatSync(fp).size > 16 * 1024 * 1024) return null;
      const parsed = JSON.parse(readFileSync(fp, "utf8")) as ExternalPackManifest;
      if (parsed.schemaVersion === "aivora-external-pack/2.0" && parsed.projectId && parsed.episodeId && Array.isArray(parsed.shots)) {
        if (!parsed.shots.every(s => s && typeof s.shotId === "string" && Number.isInteger(s.index)) ||
            new Set(parsed.shots.map(s => s.shotId)).size !== parsed.shots.length ||
            new Set(parsed.shots.map(s => s.index)).size !== parsed.shots.length) return null;
        return parsed;
      }
      return null;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * F13 Provenance-Aware Drop Matching:
 * - Strictly checks `projectId + episodeId + shotId + full shotDigest` against `pack-manifest.json`.
 * - Any change to prompt, cameraMove, scale, performanceSheet, confirmed first frame, or reference
 *   assets invalidates the digest and routes the file to `manual_review` (never auto-matched or auto-selected).
 * - Without a trustworthy `pack-manifest.json`, NEVER auto-binds by filename index alone.
 */
export function matchExternalDropWithProvenance(input: {
  workspace: ProjectWorkspace;
  episodeId: string;
  folderDir: string;
  filePaths: string[];
  declaredProvenance?: ExternalPackProvenanceState;
}): ProvenanceMatchDecision[] {
  const manifest = readExternalPackManifest(input.folderDir);
  const recorded = manifest && matchesExportRecord(input.workspace, manifest);
  const currentShots = input.workspace.shots
    .filter((s) => s.episodeId === input.episodeId)
    .sort((a, b) => a.orderIndex - b.orderIndex);
  const currentById = new Map(currentShots.map((s, idx) => [s.id, { shot: s, index: idx + 1 }]));

  const decisions: ProvenanceMatchDecision[] = [];
  const digests = new Map<string, string>();

  for (const filePath of input.filePaths) {
    const fileName = path.basename(filePath);

    if (manifest && (manifest.projectId !== input.workspace.project.id || manifest.episodeId !== input.episodeId)) {
      decisions.push({
        filePath,
        fileName,
        status: "manual_review",
        matchedShotId: null,
        provenanceState: "unknown",
        reason: `外采包来源工程/分集不匹配（包内工程「${manifest.projectName}」ID ${manifest.projectId} ≠ 当前工程 ID ${input.workspace.project.id}），已转入人工核对，绝不自动入库或覆盖定稿。`,
      });
      continue;
    }

    const idx = parseShotIndexFromFilename(fileName);
    if (idx === null) {
      decisions.push({
        filePath,
        fileName,
        status: "unmatched",
        matchedShotId: null,
        provenanceState: input.declaredProvenance ?? "unknown",
        reason: "文件名不含镜头编号，请人工指定归属镜头（仅新增候选，不覆盖定稿）。",
      });
      continue;
    }

    if (manifest) {
      const manifestShot = manifest.shots.find((s) => s.index === idx);
      if (!manifestShot) {
        decisions.push({
          filePath,
          fileName,
          status: "manual_review",
          matchedShotId: null,
          provenanceState: "unknown",
          reason: `外采清单中找不到第 ${idx} 镜记录，已转入人工核对。`,
        });
        continue;
      }
      const curEntry = currentById.get(manifestShot.shotId);
      if (!curEntry) {
        decisions.push({
          filePath,
          fileName,
          status: "manual_review",
          matchedShotId: null,
          provenanceState: "unknown",
          reason: `原第 ${idx} 镜（ID ${manifestShot.shotId}）在当前分集中已删除，已转入人工核对。`,
        });
        continue;
      }
      if (curEntry.index !== idx) {
        decisions.push({
          filePath,
          fileName,
          status: "manual_review",
          matchedShotId: null,
          provenanceState: manifest.provenanceState,
          reason: `镜头顺序在外采后已调整（原第 ${idx} 镜「${manifestShot.title}」现位于第 ${curEntry.index} 位），为防错配已转入人工核对，不触碰任何定稿。`,
        });
        continue;
      }
      const curDigest = digests.get(curEntry.shot.id) ?? computeShotPackDigest(curEntry.shot, {
        workspace: input.workspace,
        projectDir: input.workspace.dirPath,
      });
      digests.set(curEntry.shot.id, curDigest);
      const dir = existsSync(path.join(input.folderDir, "pack-manifest.json")) ? input.folderDir : path.dirname(input.folderDir);
      if (!recorded || manifestShot.imageSlots === undefined || !slotsCurrent(dir, manifestShot.imageSlots) ||
          !sameSpatialSource(input.workspace, curEntry.shot, manifestShot.imageSlots) ||
          manifestShot.finalPrompt === undefined || sha256Hex(manifestShot.finalPrompt).slice(0,16) !== manifestShot.finalPromptSha256 ||
          curDigest !== manifestShot.shotDigest) {
        decisions.push({
          filePath,
          fileName,
          status: "manual_review",
          matchedShotId: null,
          provenanceState: manifest.provenanceState,
          reason: `第 ${idx} 镜在外采后提示词、运镜、表演单或参考图已变更（版本摘要不一致），已转入人工核对，确认后可作为候选入库。`,
        });
        continue;
      }
      decisions.push({
        filePath,
        fileName,
        status: "matched",
        matchedShotId: curEntry.shot.id,
        provenanceState: input.declaredProvenance ?? manifest.provenanceState,
        reason: `ID 与版本摘要核验一致（${curEntry.shot.title}），仍需人工指定归属，网页输入未核实。`,
      });
      continue;
    }

    const fallbackShot = currentShots[idx - 1];
    decisions.push({
      filePath,
      fileName,
      status: fallbackShot ? "manual_review" : "unmatched",
      matchedShotId: null,
      provenanceState: input.declaredProvenance ?? "self_reported",
      reason: fallbackShot
        ? `缺少 pack-manifest.json 来源清单（自报编号 ${idx}），已转入人工确认以防同名/改序/改版错配。`
        : `未找到编号 ${idx} 对应镜头。`,
    });
  }

  return decisions;
}
