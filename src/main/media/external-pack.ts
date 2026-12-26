import { alreadyClaimed } from "./return-origin";
import { importShotTakeInDb } from "../storage/media-import";
import { enrichChineseExternalPrompt, prepareExternalPackRefAssets } from "./external-pack-refs";
import { flowDispatchBlock } from "../jobs/flow-dispatch";
import { randomUUID } from "node:crypto";
import {
  constants as fsConstants, copyFileSync, existsSync, mkdirSync, mkdtempSync,
  readdirSync, lstatSync, unlinkSync, writeFileSync,
} from "node:fs";
import path from "node:path";
import { isSvgPlaceholderPath, resolveConfirmedFirstFrameTake } from "../../shared/media-selection";
import { formatFlowPromptForShot } from "../../shared/performance-sheet";
import { evaluateEpisodeScriptSyncStatus, STALE_SCRIPT_GENERATION_MESSAGE } from "../../shared/script-sync";
import type { ProjectWorkspace } from "../../shared/types/domain";
import type {
  ExternalDropCommitInput,
  ExternalDropCommitResult,
  ExternalDropMatchItem,
  ExternalDropScanResult,
  ExternalPackExportResult,
} from "../../shared/types/external-pack";
import { injectLockedReferences } from "../providers/ref-image-injector";
import { sha256FileSyncChunked } from "../storage/cas-file";
import type { ProjectStore } from "../storage/project-store";
import { resolveConfinedMediaPath } from "./media-protocol";
import { probeFileDurationSec } from "./motion-filters";
import {
  matchExternalDropWithProvenance,
  parseShotIndexFromFilename,
  writeExternalPackManifest,
} from "./external-pack-provenance";
import { exportShotSpatialGuidesToPack } from "./spatial-pack-helper";

export { parseShotIndexFromFilename } from "./external-pack-provenance";

const VIDEO_EXTS = new Set([".mp4", ".webm", ".mov", ".m4v", ".mkv"]);
const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp"]);
const TEMP_EXTS = new Set([".part", ".crdownload", ".tmp", ".download"]);

function sanitizeSegment(raw: string, fallback: string): string {
  const withoutCtrl = Array.from(raw)
    .map((ch) => (ch.charCodeAt(0) < 32 ? " " : ch))
    .join("");
  const cleaned = withoutCtrl
    .replace(/[<>:"/\\|?*]/g, " ")
    .replace(/\s+/g, "_")
    .replace(/^[._]+|[._]+$/g, "")
    .slice(0, 36);
  return cleaned || fallback;
}

function createPackDirectory(parent: string, name: string): string {
  const root = path.resolve(parent);
  mkdirSync(root, { recursive: true });
  const preferred = path.join(root, name);
  try {
    // Atomically reserve the legacy name for the first run only.
    mkdirSync(preferred);
    return preferred;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    // Each run owns its manifest and returns. Never empty or reuse an earlier pack.
    return mkdtempSync(`${preferred}_`);
  }
}

export function exportExternalShotPack(input: {
  workspace: ProjectWorkspace;
  projectDir: string;
  episodeId: string;
  targetDir: string;
  includeNonPaidVideo?: boolean;
}): ExternalPackExportResult {
  const episode = input.workspace.episodes.find((e) => e.id === input.episodeId);
  if (!episode) {
    return { ok: false, message: "找不到当前分集" };
  }
  const epShots = input.workspace.shots
    .filter((s) => s.episodeId === input.episodeId)
    .sort((a, b) => a.orderIndex - b.orderIndex);
  if (epShots.length === 0) {
    return { ok: false, message: "当前分集尚无镜头，请先在分镜页准备镜头" };
  }

  if (evaluateEpisodeScriptSyncStatus(input.workspace, input.episodeId).isStale) {
    return { ok: false, message: STALE_SCRIPT_GENERATION_MESSAGE };
  }

  const indexedShots = epShots.map((shot, idx) => ({ shot, episodeIndex: idx + 1 }));
  const targetEntries = input.includeNonPaidVideo
    ? indexedShots
    : indexedShots.filter((entry) => (entry.shot.videoPlanMode ?? "paid_video") === "paid_video");
  const excludedStillCount = input.includeNonPaidVideo
    ? 0
    : indexedShots.filter((e) => e.shot.videoPlanMode === "still_motion").length;
  const excludedSkipCount = input.includeNonPaidVideo
    ? 0
    : indexedShots.filter((e) => e.shot.videoPlanMode === "skip").length;

  const inputs = new Map<string, Pick<ReturnType<typeof injectLockedReferences>, "finalPrompt" | "orderedReferenceItems" | "injectedRefs">>();
  for (const { shot } of targetEntries) {
    if (shot.videoGenMode === "first_last" && !resolveConfirmedFirstFrameTake(shot, input.workspace.takes))
      return { ok: false, message: shot.title + " · 首尾帧桥接缺少确认首图，请先补齐。" };
    const critical = flowDispatchBlock(input.workspace, shot);
    if (critical) return { ok: false, message: shot.title + " · " + critical };
    const { missingRequiredRefs, orderedReferenceItems, finalPrompt, injectedRefs } =
      injectLockedReferences(input.workspace, input.projectDir, shot, null);
    if (missingRequiredRefs.length)
      return { ok: false, message: shot.title + " · 必需参考未齐，请核对后重新打包。" + missingRequiredRefs[0]!.reason };
    inputs.set(shot.id, { orderedReferenceItems, finalPrompt, injectedRefs });
  }
  if (targetEntries.length === 0) {
    return {
      ok: false,
      exportedShotsCount: 0,
      excludedStillCount,
      excludedSkipCount,
      message: "当前分集没有标记为「计划生视频」的镜头（其余均为静帧推拉或跳过），无需导出视频外采包。",
    };
  }

  const packFolderName = `${sanitizeSegment(input.workspace.project.name, "作品")}_${sanitizeSegment(episode.title, "分集")}_外采包`;
  const outputDir = createPackDirectory(input.targetDir, packFolderName);
  const framesDir = path.join(outputDir, "首帧图");
  const dropDir = path.join(outputDir, "回流放入这里");
  mkdirSync(framesDir);
  mkdirSync(dropDir);
  const refs = prepareExternalPackRefAssets(input.workspace, input.projectDir, outputDir);

  let copiedFirstFramesCount = 0;
  let missingFirstFramesCount = 0;
  const firstFrameFilesByShotId: Record<string, string | null> = {};
  const flowPromptsByShotId = new Map<string, string>();
  const excludedParts: string[] = [];
  if (excludedStillCount > 0) excludedParts.push(`${excludedStillCount} 镜静帧推拉`);
  if (excludedSkipCount > 0) excludedParts.push(`${excludedSkipCount} 镜跳过`);
  const filterNote =
    excludedParts.length > 0
      ? `（原分集共 ${epShots.length} 镜，已自动排除 ${excludedParts.join("、")}，保留原始镜号防回流错位）`
      : "（适用于 Google Flow / 即梦网页版 / 可灵网页版等外采工作流）";

  const mdLines: string[] = [
    `# ${input.workspace.project.name} · ${episode.title} — 网页外采镜头包`,
    "",
    `- 画面比例：\`${input.workspace.project.aspectRatio}\` · 画风：${input.workspace.project.stylePreset || "默认"}`,
    `- 本次需生视频镜头：${targetEntries.length} 镜${filterNote}`,
    `- 回流规则：将生成的视频保存到 \`回流放入这里/\`，文件名以**原始镜头编号**开头（如 \`01.mp4\`、\`03_v2.mp4\`、\`镜03_flow.mp4\`），回到 AIVORA 点击「扫描回流目录」后逐项确认归属。`,
    "",
  ];
  const txtLines: string[] = [
    `${input.workspace.project.name} - ${episode.title} 外采提示词总表（共 ${targetEntries.length} 镜需生视频${excludedParts.length > 0 ? `，已跳过 ${excludedParts.join("、")}，保留原镜号` : ""}）`,
    "============================================================",
    "",
  ];

  targetEntries.forEach(({ shot, episodeIndex }) => {
    const num = String(episodeIndex).padStart(2, "0");
    const safeTitle = sanitizeSegment(shot.title, `镜${num}`);
    const firstFrameTake = resolveConfirmedFirstFrameTake(shot, input.workspace.takes);
    let frameNote = "（暂无真实首帧图，可用文生视频或先在分镜页补首帧）";
    firstFrameFilesByShotId[shot.id] = null;

    if (firstFrameTake && !isSvgPlaceholderPath(firstFrameTake.mediaPath)) {
      const srcAbs = resolveConfinedMediaPath(input.projectDir, firstFrameTake.mediaPath);
      if (srcAbs && existsSync(srcAbs)) {
        const ext = path.extname(srcAbs).toLowerCase() || ".png";
        const frameFileName = `${num}_${safeTitle}${ext}`;
        copyFileSync(srcAbs, path.join(framesDir, frameFileName));
        copiedFirstFramesCount += 1;
        frameNote = `首帧图/${frameFileName}`;
        firstFrameFilesByShotId[shot.id] = frameNote;
      } else {
        missingFirstFramesCount += 1;
      }
    } else {
      missingFirstFramesCount += 1;
    }

    const spatialGuide = exportShotSpatialGuidesToPack({
      projectDir: input.projectDir,
      packOutputDir: outputDir,
      shot,
      shotNumPadded: num,
      safeTitle,
    });
    const prepared = inputs.get(shot.id)!;
    const slots = refs.slots(shot, prepared.orderedReferenceItems, firstFrameFilesByShotId[shot.id] ?? null);
    refs.addSpatial(shot, spatialGuide);
    const chinesePrompt = enrichChineseExternalPrompt(input.workspace, shot, epShots[episodeIndex - 2] ?? null, prepared.finalPrompt, slots);
    const flowRes = formatFlowPromptForShot({ workspace: input.workspace, shot, mode: "auto" });
    flowPromptsByShotId.set(shot.id, flowRes.prompt);
    const refSummary =
      prepared.injectedRefs.length > 0
        ? prepared.injectedRefs.map((r) => `${r.name}(${r.description || "保持一致"})`).join("；")
        : "无已确认参考";
    mdLines.push(
      `## 镜 ${num} · ${shot.title}`,
      `- **建议回流文件名**：\`${num}.mp4\` 或 \`${num}_v2.mp4\``,
      `- **对应首帧**：\`${frameNote}\``,
      ...(spatialGuide.refVideoRelNote ? [`- **运动参考（本地文件，Flow 不接收视频）**：\`${spatialGuide.refVideoRelNote}\``] : []),
      ...(spatialGuide.endFrameRelNote ? [`- **对应目标尾帧**：\`${spatialGuide.endFrameRelNote}\``] : []),
      ...(spatialGuide.staleBlockingWarning ? [`- **3D 沙盘提示**：${spatialGuide.staleBlockingWarning}`] : []),
      `- **景别 / 运镜 / 时长**：${shot.scale} / ${shot.cameraMove} / ${shot.durationSec}s`,
      `- **已确认参考设定**：${refSummary}`,
      shot.dialogue.trim() ? `- **台词**：${shot.speaker ? `${shot.speaker}：` : ""}${shot.dialogue.trim()}` : "- **台词**：无",
      `- **中文提示词（即梦 / 可灵推荐）**：`,
      "```text",
      chinesePrompt,
      "```",
      flowRes.usedPerformanceSheet ? "- **单镜表演单提示词（Google Flow / Veo）**：" : "- **Flow 提示词（Google Flow / Veo）**：",
      "```text",
      flowRes.prompt,
      "```",
      "",
    );

    txtLines.push(
      `[镜 ${num}] ${shot.title} (${shot.scale} / ${shot.cameraMove} / ${shot.durationSec}s)`,
      `首帧图: ${frameNote}`,
      ...(spatialGuide.refVideoRelNote ? [`本地运动参考（Flow 不接收视频） ${spatialGuide.refVideoRelNote}`] : []),
      ...(spatialGuide.endFrameRelNote ? [`目标尾帧: ${spatialGuide.endFrameRelNote}`] : []),
      `回流命名: ${num}.mp4`,
      `中文提示词: ${chinesePrompt.replace(/\n+/g, " ")}`,
      `Flow提示词: ${flowRes.prompt}`,
      "------------------------------------------------------------",
      "",
    );
  });

  writeFileSync(path.join(outputDir, "提示词总表.md"), mdLines.join("\n"), "utf8");
  writeFileSync(path.join(outputDir, "提示词总表.txt"), txtLines.join("\n"), "utf8");
  writeExternalPackManifest({
    packDir: outputDir,
    projectDir: input.projectDir,
    workspace: input.workspace,
    episodeId: input.episodeId,
    provenanceState: "planned",
    firstFrameFilesByShotId,
    flowPromptsByShotId,
    referenceItemsByShot: refs.itemsByShot,
    filesByShot: refs.filesByShot,
    includedShotIds: targetEntries.map((e) => e.shot.id),
  });
  writeFileSync(
    path.join(dropDir, "命名说明.txt"),
    [
      "请把在 Google Flow / 即梦网页版 / 可灵网页版生成的视频或图片放入本文件夹：",
      "1. 推荐命名：01.mp4、02.mp4、01_v2.mp4、镜03_重做.mp4、shot04.mp4，原始镜号只用于提示，入库前需确认。",
      "2. 如果网页版下载的原始文件名是随机字符（如 flow_9a8f.mp4），也可直接放进来，在 AIVORA 扫描预览页下拉指定对应镜头即可。",
      "3. 同一文件不会重复导入（按内容 SHA-256 自动去重）；浏览器未下载完的 .crdownload / .part 文件会被自动忽略。",
    ].join("\n"),
    "utf8",
  );

  const skipSummary =
    excludedParts.length > 0 ? `，已自动过滤 ${excludedParts.join("、")}并保留原镜号` : "";
  const refSummary = refs.count ? `、${refs.count} 张锁定参考资产` : "";
  const missingSummary = missingFirstFramesCount > 0
    ? `；${missingFirstFramesCount} 镜没有真实首帧，用首帧或续拍模式前请先补图`
    : "";
  return {
    ok: true,
    outputDir,
    exportedShotsCount: targetEntries.length,
    excludedStillCount,
    excludedSkipCount,
    copiedFirstFramesCount,
    missingFirstFramesCount,
    message: `已导出 ${targetEntries.length} 镜视频外采包（含 ${copiedFirstFramesCount} 张真实首帧图${refSummary}${skipSummary}）${missingSummary}`,
  };
}

export function scanExternalDropFolder(input: {
  workspace: ProjectWorkspace;
  episodeId: string;
  folderDir: string;
}): ExternalDropScanResult {
  const dir = path.resolve(input.folderDir);
  if (!existsSync(dir)) {
    return {
      ok: false,
      items: [],
      matchedCount: 0,
      unmatchedCount: 0,
      duplicateCount: 0,
      ignoredTempCount: 0,
      message: "指定的回流目录不存在",
    };
  }
  const epShots = input.workspace.shots
    .filter((s) => s.episodeId === input.episodeId)
    .sort((a, b) => a.orderIndex - b.orderIndex);
  const existingShas = new Set(
    input.workspace.takes
      .map((t) => t.mediaSha256)
      .filter((sha): sha is string => Boolean(sha)),
  );

  const entries = readdirSync(dir).sort((a, b) => a.localeCompare(b, "zh-Hans-CN", { numeric: true }));
  const shotsById = new Map(epShots.map((s) => [s.id, s]));
  const items: ExternalDropMatchItem[] = [];
  let ignoredTempCount = 0;

  const candidateFiles: Array<{
    fullPath: string;
    name: string;
    sizeBytes: number;
    mediaKind: ExternalDropMatchItem["mediaKind"];
  }> = [];

  for (const name of entries) {
    if (name.startsWith(".")) continue;
    const fullPath = path.join(dir, name);
    let stat;
    try {
      stat = lstatSync(fullPath);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;

    const ext = path.extname(name).toLowerCase();
    if (TEMP_EXTS.has(ext)) {
      ignoredTempCount += 1;
      continue;
    }
    const mediaKind: ExternalDropMatchItem["mediaKind"] | null = VIDEO_EXTS.has(ext)
      ? "video"
      : IMAGE_EXTS.has(ext)
        ? "image"
        : null;
    if (!mediaKind) continue;

    candidateFiles.push({ fullPath, name, sizeBytes: stat.size, mediaKind });
  }

  const provList =
    candidateFiles.length > 0
      ? matchExternalDropWithProvenance({
          workspace: input.workspace,
          episodeId: input.episodeId,
          folderDir: dir,
          filePaths: candidateFiles.map((c) => c.fullPath),
        })
      : [];

  for (let i = 0; i < candidateFiles.length; i += 1) {
    const c = candidateFiles[i]!;
    const sha256 = sha256FileSyncChunked(c.fullPath);
    const detectedIndex = parseShotIndexFromFilename(c.name);
    const prov = provList[i];
    const provenanceStatus: ExternalDropMatchItem["provenanceStatus"] = prov?.status ?? "unmatched";
    const provenanceReason = prov?.reason;
    const matchedShot =
      prov?.status === "matched" && prov.matchedShotId
        ? (shotsById.get(prov.matchedShotId) ?? null)
        : null;

    items.push({
      filePath: c.fullPath,
      fileName: c.name,
      sizeBytes: c.sizeBytes,
      mediaKind: c.mediaKind,
      detectedIndex,
      matchedShotId: matchedShot?.id ?? null,
      matchedShotTitle: matchedShot?.title ?? null,
      isDuplicate: existingShas.has(sha256),
      sha256,
      provenanceStatus,
      provenanceReason,
    });
  }

  const duplicateCount = items.filter((i) => i.isDuplicate).length;
  const matchedCount = items.filter((i) => !i.isDuplicate && Boolean(i.matchedShotId)).length;
  const unmatchedCount = items.filter((i) => !i.isDuplicate && !i.matchedShotId).length;

  return {
    ok: true,
    folderDir: dir,
    items,
    matchedCount,
    unmatchedCount,
    duplicateCount,
    ignoredTempCount,
    message:
      items.length === 0
        ? "目录中未找到可导入的视频或图片文件"
        : `扫描到 ${items.length} 个文件：计划相符 ${matchedCount} 个，待手动指定 ${unmatchedCount} 个，重复跳过 ${duplicateCount} 个`,
  };
}

export async function commitExternalDropImport(
  projects: ProjectStore,
  input: ExternalDropCommitInput,
): Promise<ExternalDropCommitResult> {
  if (input.items.length === 0) {
    return { ok: false, importedCount: 0, skippedCount: 0, rejectedCount: 0, message: "没有勾选可导入的文件" };
  }
  const wsBefore = projects.openProject(input.projectId);
  const targets = new Map(wsBefore.shots.filter(s => s.episodeId === input.episodeId).map(s => [s.id, s.updatedAt]));
  const duplicates = new Map<string, Set<string>>();
  for (const item of input.items) {
    const hash = item.expectedSha256?.trim().toLowerCase() ?? "";
    if (!duplicates.has(hash)) duplicates.set(hash, new Set());
    duplicates.get(hash)!.add(item.shotId);
  }
  const stagingDir = path.join(wsBefore.dirPath, ".tmp-external-import");
  mkdirSync(stagingDir, { recursive: true });

  let importedCount = 0;
  let skippedCount = 0;
  let rejectedCount = 0;
  const rejectedReasons: string[] = [];

  for (const item of input.items) {
    const fileLabel = path.basename(item.filePath);
    const expectedHash = (item.expectedSha256 ?? "").trim().toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(expectedHash)) {
      rejectedCount += 1;
      rejectedReasons.push(`文件「${fileLabel}」缺少有效的扫描校验摘要（expectedSha256），已拒绝导入，请重新扫描确认。`);
      continue;
    }
    if (!existsSync(item.filePath) || !lstatSync(item.filePath).isFile()) {
      skippedCount += 1;
      continue;
    }

    // TOCTOU-free private staging: copy external file ONCE exclusively into project-owned temp dir,
    // verify SHA-256 on THAT immutable staged copy, and run ffprobe + DB import strictly on the staged copy!
    const ext = path.extname(item.filePath).toLowerCase() || (item.mediaKind === "video" ? ".mp4" : ".png");
    const stagedPath = path.join(stagingDir, `stage_${randomUUID().replaceAll("-", "")}${ext}`);
    try {
      copyFileSync(item.filePath, stagedPath, fsConstants.COPYFILE_EXCL);
      const stagedSha = sha256FileSyncChunked(stagedPath).toLowerCase();
      if (stagedSha !== expectedHash) {
        rejectedCount += 1;
        rejectedReasons.push(
          `文件「${fileLabel}」在确认后内容已变更（校验摘要不匹配），已拒绝导入，请重新扫描核对。`,
        );
        continue;
      }

      if (!targets.has(item.shotId) || duplicates.get(stagedSha)?.size !== 1 ||
          !(item.mediaKind === "video" ? VIDEO_EXTS.has(ext) : item.mediaKind === "image" && IMAGE_EXTS.has(ext))) {
        rejectedCount++;
        rejectedReasons.push(fileLabel + " 的分集、类型或内容归属不唯一，请逐个核对。");
        continue;
      }
      const durationSec = item.mediaKind === "video" ? await probeFileDurationSec(stagedPath, "video") : null;
      if (item.mediaKind === "video" && !durationSec) throw new Error("无法核实视频时长。");
      const added = projects.withProjectDb(input.projectId, (db, dir) => db.transaction(() => {
        if (dir !== wsBefore.dirPath || !db.get(`SELECT 1 FROM shots s JOIN episodes e ON e.id=s.episode_id
          WHERE s.id=? AND e.id=? AND e.project_id=? AND s.updated_at=?`,
          item.shotId, input.episodeId, input.projectId, targets.get(item.shotId)!) ||
          sha256FileSyncChunked(stagedPath) !== stagedSha) throw new Error("镜头或回片已变化，请重新扫描。");
        if (alreadyClaimed(db, stagedSha)) return false;
        importShotTakeInDb(db, dir, { projectId: input.projectId, shotId: item.shotId, kind: item.mediaKind,
          sourceFilePath: stagedPath, durationSec, preserveExistingSelection: true,
          providerInfoLabel: "外采人工认领（网页输入未核实） · 回片 " + stagedSha + " · 镜头 " + item.shotId });
        return true;
      }));
      if (added) importedCount++;
      else skippedCount++;
    } catch (err) {
      rejectedCount++;
      rejectedReasons.push(fileLabel + " · " + (err instanceof Error ? err.message : "导入失败"));
    } finally {
      if (existsSync(stagedPath)) {
        try {
          unlinkSync(stagedPath);
        } catch {
          // Best-effort cleanup of private staging copy
        }
      }
    }
  }

  const fresh = projects.openProject(input.projectId);
  const summaryParts: string[] = [];
  if (importedCount > 0) {
    summaryParts.push(`已导入 ${importedCount} 个候选，当前版本不变。请在分镜中预览后选用。`);
  }
  if (rejectedCount > 0) summaryParts.push(`因内容变更或校验不符拦截 ${rejectedCount} 个`);
  if (skippedCount > 0) summaryParts.push(`跳过重复/缺失 ${skippedCount} 个`);

  return {
    ok: importedCount > 0,
    importedCount,
    skippedCount,
    rejectedCount,
    rejectedReasons,
    workspace: fresh,
    message:
      summaryParts.length > 0
        ? summaryParts.join("；") + (rejectedReasons[0] ? `（${rejectedReasons[0]}）` : "")
        : "所有选中文件均已存在，无需重复导入",
  };
}
