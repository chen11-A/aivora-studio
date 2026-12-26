import { assertTakeMutable, updateLocalRejection, type LocalRejectionScope } from "../storage/local-rejection";
import { alreadyClaimed } from "./return-origin";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { isVideoMediaPath, isSvgPlaceholderPath, resolveConfirmedFirstFrameTake } from "../../shared/media-selection";
import type { ProjectWorkspace } from "../../shared/types/domain";
import type { ExternalDownloadEvent } from "../../shared/types/external-pack";
import type {
  ExternalInboxItemView,
  ExternalInboxListResult,
  V3SimpleMediaResult,
} from "../../shared/types/v3-ipc";
import { sha256FileSyncChunked, stageContentAddressedAsset } from "../storage/cas-file";
import { ExternalInboxQueue, type PendingReturn } from "../storage/external-inbox-queue";
import { selectTakeInDb } from "../storage/shot-mutations";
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

type Enrichment = {
  durationSec: number | null;
  thumbnailDataUrl: string | null;
  dHashHex: string | null;
};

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
  private queue: ExternalInboxQueue;
  private readonly previews = new Map<string, Promise<Enrichment>>();
  private readonly pending: Array<() => void> = [];
  private active = 0;

  constructor(file?: string) {
    this.queue = new ExternalInboxQueue(file);
  }

  attach(file: string): void {
    const next = new ExternalInboxQueue(file);
    this.close();
    this.queue = next;
  }

  close(): void {
    this.queue.db.close();
    this.previews.clear();
  }

  clear(): void {
    this.queue.db.run("DELETE FROM pending");
    this.previews.clear();
  }

  size(): number {
    return this.queue.db.get<{ count: number }>("SELECT COUNT(*) AS count FROM pending")!.count;
  }

  enqueueDetectedDownload(event: ExternalDownloadEvent, projectId: string | null = null): string {
    return this.queue.enqueue(event, projectId);
  }

  private preview({ id, event }: PendingReturn): Promise<Enrichment> {
    const cached = this.previews.get(id);
    if (cached) return cached;
    // Queue metadata is durable. Derivatives are disposable and bounded, even
    // when the drawer gets many refresh events while an episode downloads.
    const work = (async () => {
      if (this.active >= 2) await new Promise<void>(resolve => this.pending.push(resolve));
      else this.active++;
      try {
        const [durationSec, sig, thumbnailDataUrl] = await Promise.all([
          event.mediaKind === "video" ? probeFileDurationSec(event.filePath, "video") : null,
          computeMediaPerceptualSignature(event.filePath).catch(() => null),
          extractThumbnailDataUrl(event.filePath).catch(() => null),
        ]);
        return { durationSec, dHashHex: sig?.dHashHex ?? null, thumbnailDataUrl };
      } finally {
        const next = this.pending.shift();
        if (next) next();
        else this.active--;
      }
    })();
    this.previews.set(id, work);
    return work;
  }

  dismiss(itemId: string): { ok: boolean; remainingCount: number } {
    const deleted = this.queue.dismiss(itemId);
    this.previews.delete(itemId);
    return { ok: deleted, remainingCount: this.size() };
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

    const knownShas = new Set(workspace.takes.map((t) => t.mediaSha256).filter(Boolean));
    const rows = this.queue.list(workspace.project.id);
    const pendingIds = new Set(rows.slice(0, 96).map(row => row.id));
    for (const id of this.previews.keys()) if (!pendingIds.has(id)) this.previews.delete(id);
    const entries = await Promise.all(rows.map(async row => {
      if (knownShas.has(row.event.sha256)) {
        this.dismiss(row.id);
        return null;
      }
      if (!existsSync(row.event.filePath)) return null;
      const preview = pendingIds.has(row.id) ? await this.preview(row)
        : { durationSec: null, thumbnailDataUrl: null, dHashHex: null };
      return { ...row, ...preview };
    }));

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

    const current = new Set(this.queue.list(workspace.project.id).map(row => row.id));
    const views: ExternalInboxItemView[] = entries
      .filter((entry): entry is PendingReturn & Enrichment => entry !== null && current.has(entry.id))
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
          let tied = false;
          for (const anchor of shotAnchorHashes) {
            const sim = dHashSimilarityPct(entry.dHashHex, anchor.dHashHex);
            if (!best || sim > best.sim) {
              tied = false;
              best = { shotId: anchor.shotId, label: anchor.label, sim };
            } else if (sim === best.sim) tied = true;
          }
          if (best && !tied && best.sim >= 70) {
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
    const entry = this.queue.get(params.itemId);
    if (!entry || (entry.projectId && entry.projectId !== params.projectId)) {
      return { ok: false, message: "该收件箱条目已处理或已被忽略" };
    }
    if (!existsSync(entry.event.filePath)) {
      return { ok: false, message: "源下载文件已被移动或删除" };
    }
    try {
      if (sha256FileSyncChunked(entry.event.filePath) !== entry.event.sha256)
        return { ok: false, message: "下载文件内容已变化，请重新检测后再归入候选。" };
    } catch { return { ok: false, message: "无法读取下载文件，请重试。" }; }

    const ws = params.projects.openProject(params.projectId);
    const shot = ws.shots.find((s) => s.id === params.shotId);
    if (!params.episodeId || !ws.episodes.some(ep => ep.id === params.episodeId) ||
        (shot && shot.episodeId !== params.episodeId)) {
      return { ok: false, message: "目标镜头不属于指定分集，请重新选择。" };
    }
    if (!shot) {
      return { ok: false, message: "目标镜头不存在" };
    }

    try {
      // Stage and verify the actual bytes before entering the selection transaction.
      const staged = stageContentAddressedAsset({
        projectDir: ws.dirPath, sourceFilePath: entry.event.filePath,
        allowedExts: ALLOWED_INBOX_EXTS, prefix: "inbox_",
      });
      const abs = resolveConfinedMediaPath(ws.dirPath, staged.mediaPath);
      if (!abs || staged.mediaSha256 !== entry.event.sha256 || sha256FileSyncChunked(abs) !== entry.event.sha256)
        throw new Error("复制期间下载文件已变化，请重新检测。");
      const kind = entry.event.mediaKind;
      if (isVideoMediaPath(staged.mediaPath) !== (kind === "video"))
        throw new Error("回片类型与文件不一致。");
      const duration = kind === "video" ? await probeFileDurationSec(abs, "video") : null;
      if (sha256FileSyncChunked(abs) !== entry.event.sha256)
        throw new Error("收件条目已变化，请刷新后重试。");
      const now = new Date().toISOString();
      const takeId = this.queue.consume(entry, () => params.projects.withProjectDb(params.projectId, (db) => db.transaction(() => {
        const current = db.get<{ visual_prompt: string; updated_at: string }>(
          `SELECT s.visual_prompt, s.updated_at FROM shots s JOIN episodes e ON e.id=s.episode_id
           WHERE s.id=? AND e.id=? AND e.project_id=?`, shot.id, params.episodeId, params.projectId,
        );
        if (!current || (params.adoptImmediately && current.updated_at !== shot.updatedAt))
          throw new Error("目标镜头已变化，请重新核对后采用。");
        const prior = db.get<{ id: string; media_path: string }>(
          "SELECT id, media_path FROM takes WHERE shot_id=? AND kind=? AND media_sha256=? ORDER BY version_number DESC LIMIT 1",
          shot.id, kind, staged.mediaSha256,
        );
        if (!prior && alreadyClaimed(db, staged.mediaSha256)) throw new Error("这份素材已归入其他镜头或历史版本，请核对已有候选。");
        const id = prior?.id ?? `tk_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
        if (prior) {
          const stored = resolveConfinedMediaPath(ws.dirPath, prior.media_path);
          if (!stored || sha256FileSyncChunked(stored) !== staged.mediaSha256) throw new Error("候选文件已变化。");
        } else {
          db.run(
            `INSERT INTO takes (id, shot_id, kind, version_number, media_path, media_sha256, prompt_snapshot,
              provider_info, is_selected, duration_sec, created_at)
             SELECT ?, ?, ?, COALESCE(MAX(version_number), 0)+1, ?, ?, ?, ?, 0, ?, ?
             FROM takes WHERE shot_id=? AND kind IN ('image','video')`,
            id, shot.id, kind, staged.mediaPath, staged.mediaSha256, current.visual_prompt,
            `外采收件箱回流 (${entry.event.fileName})`, duration, now, shot.id,
          );
        }
        if (params.adoptImmediately) {
          if (kind === "video" && duration === null) throw new Error("视频时长未知，不能采用。");
          selectTakeInDb(db, { projectId: params.projectId, shotId: shot.id, kind, takeId: id,
            verifiedDurationSec: duration ?? undefined });
        } else {
          db.run("UPDATE projects SET updated_at = ? WHERE id = ?", now, params.projectId);
        }
        return id;
      })));
      this.previews.delete(entry.id);
      const workspace = params.projects.openProject(params.projectId);
      return {
        ok: true, takeId, mediaPath: workspace.takes.find(t => t.id === takeId)?.mediaPath, workspace,
        message: `已将「${entry.event.fileName}」归入「${shot.title}」` +
          (params.adoptImmediately ? "并设为当前采用版本" : "候选篮（未覆盖当前已采用版本）"),
      };
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : "归入失败，请重试。" };
    }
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
    decision?: LocalRejectionScope;
  },
): { ok: boolean; workspace?: ProjectWorkspace; message: string } {
  if (input.rejected !== undefined) return updateLocalRejection(projects, input);
  try { assertTakeMutable(projects.openProject(input.projectId), input.takeId); }
  catch (e) { return { ok: false, message: (e as Error).message }; }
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
    db.run(
      `UPDATE takes SET rating = ?, favorite = ? WHERE id = ?`,
      nextRating,
      nextFav,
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
      try { assertTakeMutable(projects.openProject(input.projectId), input.takeId, true); }
      catch (e) { errMsg = (e as Error).message; return; }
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
