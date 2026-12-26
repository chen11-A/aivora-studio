import { recordVideoAudio } from "./video-audio-evidence";
import { guardRepairAdoption, guardRetakeImport } from "./repair-adoption";
import { guardShotEdit } from "./frozen-edit";
import { assertShotUnlocked } from "./shot-lock-ops";
import { isKnownSpatialImage } from "./spatial-import-origin";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { DialogueTurnSchema } from "../../shared/types/v3-production";
import { buildImportedSpeechSnapshot, isSvgPlaceholderPath } from "../../shared/media-selection";
import {
  UpdateAssetInputSchema,
  type Asset,
  type AssetKind,
  type TakeKind,
  type UpdateAssetInput,
} from "../../shared/types/domain";
import { SceneSpatialWorldSchema } from "../../shared/types/spatial-stage";
import { sha256FileSyncChunked, stageContentAddressedAsset } from "./cas-file";
import type { SqliteDriver } from "./sqlite-driver";
import { parseAssetV3Fields, persistAssetV3FieldsInDb } from "./v3-row-parsers";

const ALLOWED_IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp"]);
const ALLOWED_VIDEO_EXTS = new Set([".mp4", ".webm", ".mov", ".m4v", ".mkv"]);
const ALLOWED_AUDIO_EXTS = new Set([".mp3", ".wav", ".m4a", ".aac", ".ogg", ".flac"]);

function copyContentAddressedAsset(
  projectDir: string,
  sourceFilePath: string,
  allowedExts: Set<string>,
): { mediaPath: string; mediaSha256: string; baseName: string } {
  return stageContentAddressedAsset({ projectDir, sourceFilePath, allowedExts });
}

export function parseCandidatePaths(raw: unknown, currentPath?: string | null): string[] {
  let list: string[] = [];
  try {
    const parsed = JSON.parse(String(raw ?? "[]")) as unknown;
    if (Array.isArray(parsed)) {
      list = parsed.filter((v): v is string => typeof v === "string" && v.length > 0);
    }
  } catch {
    list = [];
  }
  if (currentPath && !list.includes(currentPath)) {
    list = [currentPath, ...list];
  }
  return list.slice(0, 8);
}

export function rowToAsset(row: Record<string, unknown>): Asset {
  const mediaPath = row.media_path ? String(row.media_path) : null;
  let spatialWorld: Asset["spatialWorld"] = null;
  if (row.spatial_world_json) {
    try {
      const parsed = SceneSpatialWorldSchema.safeParse(JSON.parse(String(row.spatial_world_json)));
      if (parsed.success) spatialWorld = parsed.data;
    } catch {
      spatialWorld = null;
    }
  }
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    kind: row.kind as AssetKind,
    name: String(row.name),
    description: String(row.description ?? ""),
    lightingNotes: String(row.lighting_notes ?? ""),
    spatialWorld,
    mediaPath,
    mediaSha256: row.media_sha256 ? String(row.media_sha256) : null,
    candidatePaths: parseCandidatePaths(row.candidate_paths_json, mediaPath),
    lockedRef: Number(row.locked_ref) === 1,
    voiceId: row.voice_id ? String(row.voice_id) : null,
    updatedAt: String(row.updated_at),
    ...parseAssetV3Fields(row),
  };
}

export function updateAssetInDb(db: SqliteDriver, rawInput: UpdateAssetInput): Asset {
  const input = UpdateAssetInputSchema.parse(rawInput);
  const now = new Date().toISOString();
  const row = db.get<Record<string, unknown>>(`SELECT * FROM assets WHERE id = ?`, input.assetId);
  if (!row) throw new Error("资产不存在");

  const nextName = input.name ?? String(row.name);
  const nextDesc = input.description ?? String(row.description ?? "");
  const nextLighting = input.lightingNotes ?? String(row.lighting_notes ?? "");
  const nextVoice = input.voiceId !== undefined ? input.voiceId : (row.voice_id as string | null);
  const nextLocked =
    input.lockedRef === undefined ? Number(row.locked_ref) : input.lockedRef ? 1 : 0;
  const sanitizeWorldRel = (val: string | null | undefined): string | null => {
    if (!val) return null;
    const norm = val.trim().replaceAll("\\", "/");
    if (!norm.startsWith("assets/") || norm.includes("..") || /^[a-zA-Z]:/.test(norm)) {
      throw new Error("3D 场景空间文件路径必须位于当前工程 assets/ 目录内");
    }
    return norm;
  };
  // 编辑器打开后可能有新回片，保存旧草稿时仍保留数据库里的候选。
  const mergeWorldCandidates = () => {
    const saved = rowToAsset(row).spatialWorld?.candidates ?? [];
    const incoming = (input.spatialWorld?.candidates ?? []).map((candidate) => {
      const mediaPath = sanitizeWorldRel(candidate.mediaPath);
      const sourcePath = sanitizeWorldRel(candidate.sourcePath);
      if (!mediaPath || !sourcePath) throw new Error("空间候选文件和源图路径不能为空");
      return { ...candidate, mediaPath, sourcePath };
    });
    const all = new Map([...incoming, ...saved].map((candidate) => [candidate.mediaPath, candidate]));
    return all.size ? [...all.values()] : undefined;
  };
  const nextSpatialWorldJson =
    input.spatialWorld !== undefined
      ? input.spatialWorld
        ? JSON.stringify({
            ...input.spatialWorld,
            candidates: mergeWorldCandidates(),
            worldAssetPath: sanitizeWorldRel(input.spatialWorld.worldAssetPath),
          })
        : null
      : ((row.spatial_world_json as string | null) ?? null);

  db.transaction(() => {
    db.run(
      `UPDATE assets SET name = ?, description = ?, lighting_notes = ?, spatial_world_json = ?, voice_id = ?, locked_ref = ?, updated_at = ? WHERE id = ?`,
      nextName,
      nextDesc,
      nextLighting,
      nextSpatialWorldJson,
      nextVoice,
      nextLocked,
      now,
      input.assetId,
    );
    persistAssetV3FieldsInDb(db, input.assetId, {
      variants: input.variants,
      voiceProfile: input.voiceProfile,
    });
    db.run(`UPDATE projects SET updated_at = ? WHERE id = ?`, now, input.projectId);
  });

  const updated = db.get<Record<string, unknown>>(`SELECT * FROM assets WHERE id = ?`, input.assetId);
  if (!updated) throw new Error("资产保存后读取失败");
  return rowToAsset(updated);
}

export function importAssetImageInDb(
  db: SqliteDriver,
  projectDir: string,
  input: { projectId: string; assetId: string; sourceFilePath: string },
): Asset {
  const row = db.get<Record<string, unknown>>(`SELECT * FROM assets WHERE id = ?`, input.assetId);
  if (!row) throw new Error("资产不存在");
  const copied = copyContentAddressedAsset(projectDir, input.sourceFilePath, ALLOWED_IMAGE_EXTS);
  const prevMedia = row.media_path ? String(row.media_path) : null;
  const prevCandidates = parseCandidatePaths(row.candidate_paths_json, prevMedia);
  const nextCandidates = [
    copied.mediaPath,
    ...prevCandidates.filter((p) => p !== copied.mediaPath),
  ].slice(0, 8);
  const keepConfirmedRaster = Number(row.locked_ref) === 1 && Boolean(prevMedia) && !isSvgPlaceholderPath(prevMedia);
  const now = new Date().toISOString();
  db.transaction(() => {
    if (keepConfirmedRaster) {
      db.run(
        `UPDATE assets SET candidate_paths_json = ?, updated_at = ? WHERE id = ?`,
        JSON.stringify(nextCandidates),
        now,
        input.assetId,
      );
    } else {
      db.run(
        `UPDATE assets SET media_path = ?, media_sha256 = ?, candidate_paths_json = ?, updated_at = ? WHERE id = ?`,
        copied.mediaPath,
        copied.mediaSha256,
        JSON.stringify(nextCandidates),
        now,
        input.assetId,
      );
    }
    db.run(`UPDATE projects SET updated_at = ? WHERE id = ?`, now, input.projectId);
  });
  const updated = db.get<Record<string, unknown>>(`SELECT * FROM assets WHERE id = ?`, input.assetId);
  if (!updated) throw new Error("定妆参考图更新失败");
  return rowToAsset(updated);
}

export function selectAssetCandidateInDb(
  db: SqliteDriver,
  projectDir: string,
  input: { projectId: string; assetId: string; mediaPath: string },
): Asset {
  const row = db.get<Record<string, unknown>>(`SELECT * FROM assets WHERE id = ?`, input.assetId);
  if (!row) throw new Error("资产不存在");
  const candidates = parseCandidatePaths(
    row.candidate_paths_json,
    row.media_path ? String(row.media_path) : null,
  );
  if (!candidates.includes(input.mediaPath)) {
    throw new Error("指定的定妆候选图不在历史列表中");
  }
  let nextSha = row.media_sha256 ? String(row.media_sha256) : null;
  const absPath = path.resolve(projectDir, input.mediaPath);
  if (absPath.startsWith(path.resolve(projectDir)) && existsSync(absPath)) {
    nextSha = sha256FileSyncChunked(absPath);
  }
  const now = new Date().toISOString();
  db.transaction(() => {
    db.run(
      `UPDATE assets SET media_path = ?, media_sha256 = ?, locked_ref = 1, updated_at = ? WHERE id = ?`,
      input.mediaPath,
      nextSha,
      now,
      input.assetId,
    );
    db.run(`UPDATE projects SET updated_at = ? WHERE id = ?`, now, input.projectId);
  });
  const updated = db.get<Record<string, unknown>>(`SELECT * FROM assets WHERE id = ?`, input.assetId);
  if (!updated) throw new Error("切换定妆候选图失败");
  return rowToAsset(updated);
}

export function importShotTakeInDb(
  db: SqliteDriver,
  projectDir: string,
  input: {
    projectId: string;
    shotId: string;
    kind: TakeKind;
    sourceFilePath: string;
    durationSec?: number | null;
    preserveExistingSelection?: boolean;
    audioProbe?: { digest: string; present: boolean };
    /** 覆盖默认的来源标签（如「[3D预演垫图]」），便于在版本列表中区分 */
    providerInfoLabel?: string;
    flowReturn?: { expectedSha256: string; prompt: string };
  },
): void {
  const shot = db.get<{
    visual_prompt: string; dialogue: string; subtitle: string; speaker: string;
    speaker_asset_id: string | null; speech_style: string | null; dialogue_turns_json: string | null;
  }>(
    `SELECT s.visual_prompt, s.dialogue, s.subtitle, s.speaker, s.speaker_asset_id, s.speech_style, s.dialogue_turns_json
     FROM shots s JOIN episodes e ON e.id = s.episode_id WHERE s.id = ? AND e.project_id = ?`,
    input.shotId, input.projectId,
  );
  if (!shot) throw new Error("镜头不存在或不属于当前作品");

  let speechSnapshot = "";
  if (input.kind === "speech") {
    const actors = db.all<Pick<Asset, "id" | "kind" | "name" | "voiceId">>(
      "SELECT id, kind, name, voice_id AS voiceId FROM assets WHERE project_id = ?", input.projectId,
    );
    speechSnapshot = buildImportedSpeechSnapshot({
      speaker: shot.speaker, speakerAssetId: shot.speaker_asset_id, speechStyle: shot.speech_style ?? "",
      dialogue: shot.dialogue, subtitle: shot.subtitle,
      dialogueTurns: z.array(DialogueTurnSchema).parse(JSON.parse(shot.dialogue_turns_json || "[]")),
    }, actors);
  }

  guardShotEdit(db, input.projectId, input.shotId);
  if (!input.preserveExistingSelection) assertShotUnlocked(db, input.shotId, "导入并直接采用素材");
  if (input.kind === "video" && !input.preserveExistingSelection) guardRepairAdoption(db, input);
  const allowed =
    input.kind === "video"
      ? ALLOWED_VIDEO_EXTS
      : input.kind === "image"
        ? ALLOWED_IMAGE_EXTS
        : ALLOWED_AUDIO_EXTS;
  const copied = copyContentAddressedAsset(projectDir, input.sourceFilePath, allowed);
  const renamedBake = input.kind === "image" && !input.providerInfoLabel?.includes("[3D预演垫图]") &&
    isKnownSpatialImage(db, projectDir, input.shotId, copied.mediaSha256);
  if (renamedBake && !input.preserveExistingSelection) {
    throw new Error("这份素材是空间预演图，请从沙盘确认构图试验后再选用。");
  }
  const originLabel = renamedBake ? "[3D预演垫图] 同内容导入 · " + copied.baseName : input.providerInfoLabel;
  const now = new Date().toISOString();
  const dur =
    typeof input.durationSec === "number" && Number.isFinite(input.durationSec) && input.durationSec > 0
      ? Number(input.durationSec.toFixed(2))
      : null;

  const maxVer =
    db.get<{ v: number | null }>(
      input.kind === "speech"
        ? `SELECT MAX(version_number) AS v FROM takes WHERE shot_id = ? AND kind = 'speech'`
        : `SELECT MAX(version_number) AS v FROM takes WHERE shot_id = ? AND kind IN ('image', 'video')`,
      input.shotId,
    )?.v ?? 0;
  const nextVer = Number(maxVer) + 1;
  const takeId = `tk_${randomUUID().replaceAll("-", "").slice(0, 10)}`;

  db.transaction(() => {
    guardShotEdit(db, input.projectId, input.shotId);
    if (input.kind === "video" && !input.preserveExistingSelection) guardRepairAdoption(db, input);
    if (input.kind === "video") guardRetakeImport(db, copied.mediaSha256);
    if (input.flowReturn) {
      if (input.kind !== "video" || !input.preserveExistingSelection ||
          copied.mediaSha256 !== input.flowReturn.expectedSha256 ||
          sha256FileSyncChunked(path.join(projectDir, copied.mediaPath)) !== copied.mediaSha256) throw new Error("回片已变化，请重新选择。");
      if (db.get("SELECT id FROM takes WHERE kind='video' AND media_sha256=? UNION ALL SELECT id FROM archived_takes WHERE kind='video' AND media_sha256=? LIMIT 1",
        copied.mediaSha256, copied.mediaSha256)) throw new Error("作品中已有这份视频或其归档，未重复认领。");
    }
    if (input.preserveExistingSelection) {
      db.run(
        `INSERT INTO takes (id, shot_id, kind, version_number, media_path, media_sha256, prompt_snapshot, provider_info, is_selected, duration_sec, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
        takeId,
        input.shotId,
        input.kind,
        nextVer,
        copied.mediaPath,
        copied.mediaSha256,
        input.kind === "speech" ? speechSnapshot : (input.flowReturn?.prompt ?? shot.visual_prompt),
        input.kind === "speech" ? `候选音频 · ${copied.baseName}` : (originLabel ?? `外采回流 · ${copied.baseName}`),
        dur,
        now,
      );
    } else if (input.kind === "speech") {
      db.run(`UPDATE takes SET is_selected = 0 WHERE shot_id = ? AND kind = 'speech'`, input.shotId);
      db.run(
        `INSERT INTO takes (id, shot_id, kind, version_number, media_path, media_sha256, prompt_snapshot, provider_info, is_selected, duration_sec, created_at)
         VALUES (?, ?, 'speech', ?, ?, ?, ?, ?, 1, ?, ?)`,
        takeId,
        input.shotId,
        nextVer,
        copied.mediaPath,
        copied.mediaSha256,
        speechSnapshot,
        `本地导入音频 · ${copied.baseName}`,
        dur,
        now,
      );
      db.run(
        `UPDATE shots SET selected_speech_take_id = ?, updated_at = ? WHERE id = ?`,
        takeId,
        now,
        input.shotId,
      );
    } else {
      db.run(
        `UPDATE takes SET is_selected = 0 WHERE shot_id = ? AND kind = ?`,
        input.shotId,
        input.kind,
      );
      db.run(
        `INSERT INTO takes (id, shot_id, kind, version_number, media_path, media_sha256, prompt_snapshot, provider_info, is_selected, duration_sec, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        takeId,
        input.shotId,
        input.kind,
        nextVer,
        copied.mediaPath,
        copied.mediaSha256,
        shot.visual_prompt,
        (originLabel ?? `本地导入 · ${copied.baseName}`),
        dur,
        now,
      );
      if (input.kind === "video") {
        if (input.audioProbe) recordVideoAudio(db, input.shotId, takeId, input.audioProbe);
        db.run(
          `UPDATE shots SET selected_video_take_id = ?, updated_at = ? WHERE id = ?`,
          takeId,
          now,
          input.shotId,
        );
      } else {
        // F04: Importing a new first-frame image NEVER wipes out an already-adopted video take!
        db.run(
          `UPDATE shots SET selected_image_take_id = ?, updated_at = ? WHERE id = ?`,
          takeId,
          now,
          input.shotId,
        );
      }
    }
    db.run(`UPDATE projects SET updated_at = ? WHERE id = ?`, now, input.projectId);
  });
}

export function importProjectBgmInDb(
  db: SqliteDriver,
  projectDir: string,
  input: { projectId: string; sourceFilePath: string; displayName?: string; description?: string },
): void {
  const copied = copyContentAddressedAsset(projectDir, input.sourceFilePath, ALLOWED_AUDIO_EXTS);
  const now = new Date().toISOString();
  const assetId = `bgm_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
  db.transaction(() => {
    db.run(
      `INSERT INTO assets (id, project_id, kind, name, description, media_path, media_sha256, locked_ref, voice_id, updated_at)
       VALUES (?, ?, 'music', ?, ?, ?, ?, 0, NULL, ?)`,
      assetId,
      input.projectId,
      input.displayName?.trim() || copied.baseName || "背景音乐",
      input.description?.trim() || "项目背景音乐",
      copied.mediaPath,
      copied.mediaSha256,
      now,
    );
    db.run(
      `UPDATE projects SET bgm_asset_id = ?, updated_at = ? WHERE id = ?`,
      assetId,
      now,
      input.projectId,
    );
  });
}

export function registerProjectBgmCandidateInDb(
  db: SqliteDriver,
  input: {
    projectId: string;
    name: string;
    mediaPath: string;
    mediaSha256: string;
    description?: string;
  },
): string {
  const now = new Date().toISOString();
  const assetId = `bgm_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
  db.transaction(() => {
    db.run(
      `INSERT INTO assets (id, project_id, kind, name, description, media_path, media_sha256, locked_ref, voice_id, updated_at)
       VALUES (?, ?, 'music', ?, ?, ?, ?, 0, NULL, ?)`,
      assetId,
      input.projectId,
      input.name.trim() || "AI 候选配乐",
      input.description ?? "AI 生成候选配乐（待试听）",
      input.mediaPath,
      input.mediaSha256,
      now,
    );
    db.run(`UPDATE projects SET updated_at = ? WHERE id = ?`, now, input.projectId);
  });
  return assetId;
}

export function applyProjectBgmAssetInDb(
  db: SqliteDriver,
  input: { projectId: string; assetId: string },
): void {
  const row = db.get<{ id: string }>(
    `SELECT id FROM assets WHERE id = ? AND project_id = ? AND kind = 'music'`,
    input.assetId,
    input.projectId,
  );
  if (!row) throw new Error("找不到指定的配乐候选素材");
  const now = new Date().toISOString();
  db.run(
    `UPDATE projects SET bgm_asset_id = ?, updated_at = ? WHERE id = ?`,
    input.assetId,
    now,
    input.projectId,
  );
}

export function deleteProjectBgmCandidateInDb(
  db: SqliteDriver,
  input: { projectId: string; assetId: string },
): void {
  const proj = db.get<{ bgm_asset_id: string | null }>(
    `SELECT bgm_asset_id FROM projects WHERE id = ?`,
    input.projectId,
  );
  if (proj?.bgm_asset_id === input.assetId) {
    throw new Error("当前正在使用的背景配乐不可直接作为候选删除，请先移除背景音乐");
  }
  const episodes = db.all<{ bgm_cues_json: string | null }>(
    `SELECT bgm_cues_json FROM episodes WHERE project_id = ?`, input.projectId,
  );
  for (const episode of episodes) {
    if (!episode.bgm_cues_json) continue;
    let cues: unknown;
    try { cues = JSON.parse(episode.bgm_cues_json); } catch {
      throw new Error("分集配乐引用无法解析，请先修复后再删除候选");
    }
    if (!Array.isArray(cues)) throw new Error("分集配乐引用格式无效，请先修复后再删除候选");
    if (cues.some((cue: unknown) => typeof cue === "object" && cue !== null && "assetId" in cue && cue.assetId === input.assetId)) {
      throw new Error("其他分集正在使用此配乐，请先移除或替换引用");
    }
  }
  const now = new Date().toISOString();
  db.transaction(() => {
    db.run(
      `DELETE FROM assets WHERE id = ? AND project_id = ? AND kind = 'music'`,
      input.assetId,
      input.projectId,
    );
    db.run(`UPDATE projects SET updated_at = ? WHERE id = ?`, now, input.projectId);
  });
}
