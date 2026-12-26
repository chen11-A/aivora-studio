import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { isSvgPlaceholderPath, resolveConfirmedFirstFrameTake } from "../../shared/media-selection";
import type { ProjectWorkspace } from "../../shared/types/domain";
import type { ExternalDownloadEvent } from "../../shared/types/external-pack";
import type {
  ExternalInboxItemView,
  ExternalInboxListResult,
  V3SimpleMediaResult,
} from "../../shared/types/v3-ipc";
import { sha256FileSyncChunked, stageContentAddressedAsset } from "../storage/cas-file";
import type { ProjectStore } from "../storage/project-store";
import { parseShotIndexFromFilename } from "./external-pack-provenance";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";
import { BASE_FFMPEG } from "./ffmpeg-presets";
import { resolveConfinedMediaPath } from "./media-protocol";
import { probeFileDurationSec } from "./motion-filters";
import { computeMediaPerceptualSignature, dHashSimilarityPct } from "./perceptual-frame-hash";

const ALLOWED_INBOX_EXTS = new Set([
  ".mp4",
  ".webm",
  ".mov",
  ".m4v",
  ".mkv",
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
]);

type QueuedInboxEntry = {
  id: string;
  event: ExternalDownloadEvent;
  durationSec: number | null;
  thumbnailDataUrl: string | null;
  dHashHex: string | null;
  enrichmentPromise: Promise<void> | null;
};

const MAX_INBOX_QUEUE = 48;
const anchorDHashCache = new Map<string, string>();

async function extractThumbnailDataUrl(filePath: string): Promise<string | null> {
  const ff = await probeFfmpegStatus();
  if (!ff.available || !ff.ffmpegPath) return null;
  const dir = mkdtempSync(path.join(tmpdir(), "aivora-inbox-thumb-"));
  const outJpg = path.join(dir, "thumb.jpg");
  try {
    await runMediaBinary(ff.ffmpegPath, [
      ...BASE_FFMPEG,
      "-i",
      filePath,
      "-frames:v",
      "1",
      "-vf",
      "scale=240:-2",
      "-q:v",
      "6",
      outJpg,
    ]);
    if (!existsSync(outJpg)) return null;
    return `data:image/jpeg;base64,${readFileSync(outJpg).toString("base64")}`;
  } catch {
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export class ExternalReturnInboxManager {
  private readonly items = new Map<string, QueuedInboxEntry>();

  clear(): void {
    this.items.clear();
  }

  size(): number {
    return this.items.size;
  }

  enqueueDetectedDownload(event: ExternalDownloadEvent): string {
    for (const [id, existing] of this.items.entries()) {
      if (existing.event.sha256 === event.sha256 || existing.event.filePath === event.filePath) {
        return id;
      }
    }
    if (this.items.size >= MAX_INBOX_QUEUE) {
      const oldestId = this.items.keys().next().value;
      if (oldestId) this.items.delete(oldestId);
    }
    const id = `inb_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
    const entry: QueuedInboxEntry = {
      id,
      event,
      durationSec: null,
      thumbnailDataUrl: null,
      dHashHex: null,
      enrichmentPromise: null,
    };
    entry.enrichmentPromise = (async () => {
      try {
        const [dur, sig, thumb] = await Promise.all([
          event.mediaKind === "video" ? probeFileDurationSec(event.filePath, "video") : Promise.resolve(null),
          computeMediaPerceptualSignature(event.filePath).catch(() => null),
          extractThumbnailDataUrl(event.filePath),
        ]);
        entry.durationSec = dur;
        entry.dHashHex = sig?.dHashHex ?? null;
        entry.thumbnailDataUrl = thumb;
      } finally {
        entry.enrichmentPromise = null;
      }
    })();
    this.items.set(id, entry);
    return id;
  }

  dismiss(itemId: string): { ok: boolean; remainingCount: number } {
    const deleted = this.items.delete(itemId);
    return { ok: deleted, remainingCount: this.items.size };
  }

  async listWithRecommendations(params: {
    workspace: ProjectWorkspace;
    episodeId?: string | null;
    watchEnabled: boolean;
    watchFolderDir: string;
  }): Promise<ExternalInboxListResult> {
    const { workspace, watchEnabled, watchFolderDir } = params;
    const epId = params.episodeId ?? workspace.episodes[0]?.id ?? null;
    const epShots = epId
      ? workspace.shots
          .filter((s) => s.episodeId === epId)
          .sort((a, b) => a.orderIndex - b.orderIndex)
      : [];

    // Drop entries whose files were deleted or already imported into this project
    const knownShas = new Set(workspace.takes.map((t) => t.mediaSha256).filter(Boolean));
    for (const [id, entry] of this.items.entries()) {
      if (!existsSync(entry.event.filePath) || knownShas.has(entry.event.sha256)) {
        this.items.delete(id);
      }
    }

    await Promise.all(
      Array.from(this.items.values()).map((e) => e.enrichmentPromise ?? Promise.resolve()),
    );

    // Precompute confirmed first-frame dHashes for shots in the active episode
    const shotAnchorHashes: Array<{
      shotId: string;
      label: string;
      dHashHex: string;
      ordinal1Based: number;
    }> = [];
    for (let idx = 0; idx < epShots.length; idx += 1) {
      const shot = epShots[idx]!;
      const label = `镜 ${String(idx + 1).padStart(2, "0")} · ${shot.title}`;
      const ffTake = resolveConfirmedFirstFrameTake(shot, workspace.takes);
      if (!ffTake || isSvgPlaceholderPath(ffTake.mediaPath)) continue;
      const abs = resolveConfinedMediaPath(workspace.dirPath, ffTake.mediaPath);
      if (!abs || !existsSync(abs)) continue;
      const cacheKey = `${ffTake.mediaSha256 ?? ffTake.mediaPath}|${abs}`;
      let hash = anchorDHashCache.get(cacheKey);
      if (!hash) {
        const sig = await computeMediaPerceptualSignature(abs).catch(() => null);
        if (sig) {
          hash = sig.dHashHex;
          anchorDHashCache.set(cacheKey, hash);
        }
      }
      if (hash) {
        shotAnchorHashes.push({
          shotId: shot.id,
          label,
          dHashHex: hash,
          ordinal1Based: idx + 1,
        });
      }
    }

    const views: ExternalInboxItemView[] = Array.from(this.items.values())
      .reverse()
      .map((entry) => {
        let recommendedShotId: string | null = null;
        let recommendedShotLabel: string | null = null;
        let similarityPct: number | null = null;
        let matchReason: "filename" | "dhash" | null = null;

        const parsedOrdinal = parseShotIndexFromFilename(entry.event.fileName);
        if (parsedOrdinal !== null && parsedOrdinal >= 1 && parsedOrdinal <= epShots.length) {
          const target = epShots[parsedOrdinal - 1]!;
          recommendedShotId = target.id;
          recommendedShotLabel = `镜 ${String(parsedOrdinal).padStart(2, "0")} · ${target.title}`;
          matchReason = "filename";
          const anchor = shotAnchorHashes.find((a) => a.shotId === target.id);
          if (anchor && entry.dHashHex) {
            similarityPct = dHashSimilarityPct(entry.dHashHex, anchor.dHashHex);
          }
        } else if (entry.dHashHex && shotAnchorHashes.length > 0) {
          let best: { shotId: string; label: string; sim: number } | null = null;
          for (const anchor of shotAnchorHashes) {
            const sim = dHashSimilarityPct(entry.dHashHex, anchor.dHashHex);
            if (!best || sim > best.sim) {
              best = { shotId: anchor.shotId, label: anchor.label, sim };
            }
          }
          if (best && best.sim >= 70) {
            recommendedShotId = best.shotId;
            recommendedShotLabel = best.label;
            similarityPct = best.sim;
            matchReason = "dhash";
          }
        }

        return {
          id: entry.id,
          filePath: entry.event.filePath,
          fileName: entry.event.fileName,
          sizeBytes: entry.event.sizeBytes,
          mediaKind: entry.event.mediaKind,
          sha256: entry.event.sha256,
          detectedAt: entry.event.detectedAt,
          durationSec: entry.durationSec,
          thumbnailDataUrl: entry.thumbnailDataUrl,
          recommendedShotId,
          recommendedShotLabel,
          similarityPct,
          matchReason,
        };
      });

    return {
      ok: true,
      items: views,
      watchEnabled,
      watchFolderDir,
    };
  }

  async assignItemToShot(params: {
    episodeId: string;
    projects: ProjectStore;
    projectId: string;
    itemId: string;
    shotId: string;
    adoptImmediately?: boolean;
  }): Promise<V3SimpleMediaResult> {
    const entry = this.items.get(params.itemId);
    if (!entry) {
      return { ok: false, message: "该收件箱条目已处理或已被忽略" };
    }
    if (!existsSync(entry.event.filePath)) {
      this.items.delete(params.itemId);
      return { ok: false, message: "源下载文件已被移动或删除" };
    }
    if (entry.enrichmentPromise) {
      await entry.enrichmentPromise;
    }
    try {
      if (sha256FileSyncChunked(entry.event.filePath) !== entry.event.sha256)
        return { ok: false, message: "下载文件内容已变化，请重新检测后再归入候选。" };
    } catch { return { ok: false, message: "无法读取下载文件，请重试。" }; }

    if (this.items.get(params.itemId) !== entry)
      return { ok: false, message: "该收件箱条目已处理或已被忽略" };
    const ws = params.projects.openProject(params.projectId);
    const shot = ws.shots.find((s) => s.id === params.shotId);
    if (!params.episodeId || !ws.episodes.some(ep => ep.id === params.episodeId) ||
        (shot && shot.episodeId !== params.episodeId)) {
      return { ok: false, message: "目标镜头不属于指定分集，请重新选择。" };
    }
    if (!shot) {
      return { ok: false, message: "目标镜头不存在" };
    }

    if (params.adoptImmediately) {
      const updated = params.projects.importShotTakeFromPath({
        projectId: params.projectId,
        shotId: shot.id,
        kind: entry.event.mediaKind,
        sourceFilePath: entry.event.filePath,
        durationSec: entry.durationSec,
      });
      this.items.delete(params.itemId);
      const adoptedTakeId =
        entry.event.mediaKind === "video"
          ? updated.shots.find((s) => s.id === shot.id)?.selectedVideoTakeId
          : updated.shots.find((s) => s.id === shot.id)?.selectedImageTakeId;
      return {
        ok: true,
        takeId: adoptedTakeId ?? undefined,
        workspace: updated,
        message: `已将「${entry.event.fileName}」归入「${shot.title}」并设为当前采用版本`,
      };
    }

    // F04 candidate-only preservation: stage into CAS and insert with `is_selected = 0`
    const staged = stageContentAddressedAsset({
      projectDir: ws.dirPath,
      sourceFilePath: entry.event.filePath,
      allowedExts: ALLOWED_INBOX_EXTS,
      prefix: "inbox_",
    });
    if (staged.mediaSha256 !== entry.event.sha256) return { ok: false, message: "复制期间下载文件已变化，请重新检测。" };
    const takeId = `tk_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
    const now = new Date().toISOString();
    params.projects.withProjectDb(params.projectId, (db) => {
      const maxVer =
        db.get<{ v: number | null }>(
          `SELECT MAX(version_number) AS v FROM takes WHERE shot_id = ? AND kind IN ('image', 'video')`,
          shot.id,
        )?.v ?? 0;
      db.transaction(() => {
        db.run(
          `INSERT INTO takes (id, shot_id, kind, version_number, media_path, media_sha256, prompt_snapshot, provider_info, is_selected, duration_sec, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
          takeId,
          shot.id,
          entry.event.mediaKind,
          Number(maxVer) + 1,
          staged.mediaPath,
          staged.mediaSha256,
          shot.visualPrompt,
          `外采收件箱回流 (${entry.event.fileName})`,
          entry.durationSec,
          now,
        );
        db.run(`UPDATE projects SET updated_at = ? WHERE id = ?`, now, params.projectId);
      });
    });
    this.items.delete(params.itemId);
    return {
      ok: true,
      takeId,
      mediaPath: staged.mediaPath,
      workspace: params.projects.openProject(params.projectId),
      message: `已将「${entry.event.fileName}」归入「${shot.title}」候选篮（未覆盖当前已采用版本）`,
    };
  }
}

export const globalExternalReturnInbox = new ExternalReturnInboxManager();

export function updateTakeMetaInProject(
  projects: ProjectStore,
  input: {
    projectId: string;
    takeId: string;
    rating?: number;
    favorite?: boolean;
    rejected?: boolean;
  },
): { ok: boolean; workspace?: ProjectWorkspace; message: string } {
  let found = false;
  projects.withProjectDb(input.projectId, (db) => {
    const row = db.get<{ rating: number | null; favorite: number | null; rejected: number | null }>(
      `SELECT rating, favorite, rejected FROM takes WHERE id = ?`,
      input.takeId,
    );
    if (!row) return;
    found = true;
    const nextRating =
      input.rating !== undefined
        ? Math.max(0, Math.min(5, Math.round(input.rating)))
        : Number(row.rating ?? 0);
    const nextFav =
      input.favorite !== undefined ? (input.favorite ? 1 : 0) : Number(row.favorite ?? 0);
    const nextRej =
      input.rejected !== undefined ? (input.rejected ? 1 : 0) : Number(row.rejected ?? 0);
    db.run(
      `UPDATE takes SET rating = ?, favorite = ?, rejected = ? WHERE id = ?`,
      nextRating,
      nextFav,
      nextRej,
      input.takeId,
    );
  });
  if (!found) return { ok: false, message: "找不到对应的候选版本" };
  return {
    ok: true,
    workspace: projects.openProject(input.projectId),
    message: "已更新版本星标状态",
  };
}

export function deleteCandidateTakeInProject(
  projects: ProjectStore,
  input: { projectId: string; shotId: string; takeId: string },
): { ok: boolean; workspace?: ProjectWorkspace; message: string } {
  let errMsg: string | null = null;
  projects.withProjectDb(input.projectId, (db) => {
    const take = db.get<{ id: string; is_selected: number; version_number: number }>(
      `SELECT id, is_selected, version_number FROM takes WHERE id = ? AND shot_id = ?`,
      input.takeId,
      input.shotId,
    );
    if (!take) {
      errMsg = "找不到指定的历史候选版本";
      return;
    }
    const shot = db.get<{
      selected_image_take_id: string | null;
      selected_video_take_id: string | null;
      selected_speech_take_id: string | null;
    }>(
      `SELECT selected_image_take_id, selected_video_take_id, selected_speech_take_id FROM shots WHERE id = ?`,
      input.shotId,
    );
    if (
      take.is_selected === 1 ||
      shot?.selected_image_take_id === input.takeId ||
      shot?.selected_video_take_id === input.takeId ||
      shot?.selected_speech_take_id === input.takeId
    ) {
      errMsg = "当前正在选用的版本不可直接删除，请先切换采用其他版本后再清理废片。";
      return;
    }
    db.transaction(() => {
      db.run(`DELETE FROM takes WHERE id = ? AND shot_id = ?`, input.takeId, input.shotId);
      db.run(`UPDATE projects SET updated_at = ? WHERE id = ?`, new Date().toISOString(), input.projectId);
    });
  });
  if (errMsg) return { ok: false, message: errMsg };
  return {
    ok: true,
    workspace: projects.openProject(input.projectId),
    message: "已移除未选用的废片候选",
  };
}
