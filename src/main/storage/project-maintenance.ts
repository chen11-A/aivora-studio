import { existsSync, statSync } from "node:fs";
import path from "node:path";
import type { Scene, Shot, Take } from "../../shared/types/domain";
import type { SqliteDriver, SqlParam } from "./sqlite-driver";
import { cleanupPathKey, stageAssetCleanup, type AssetCleanupCandidate } from "./asset-cleanup-staging";
import { encodeSqlRow, type SqlSnapshotRow } from "./sql-row-snapshot";
import { snapshotShotLinkedRows, type ShotLinkedRows } from "./shot-linked-snapshot";

export type PersistedDirectorUndoSnapshot = {
  projectId: string;
  episodeId: string;
  createdAssetIds: string[];
  scenes: (Scene & { rawSceneRow?: SqlSnapshotRow })[];
  shots: (Shot & { shotSpecJson?: string | null; approvalStatus?: string; rawShotRow?: SqlSnapshotRow })[];
  takes: Take[];
  dialogueApprovals?: { shot_id: string; proposal_id: string; input_digest: string; approved_at: string }[];
  firstFrameReviews?: { shot_id: string; input_digest: string; conditions_json: string; confirmed_at: string }[];
  shotLinkedRows?: ShotLinkedRows;
  postApplyDigest?: string;
  previousAppliedScriptDigest?: string | null;
};

export function saveDirectorUndoSnapshot(
  db: SqliteDriver,
  undoToken: string,
  snapshot: PersistedDirectorUndoSnapshot,
): void {
  const now = new Date().toISOString();
  // The workspace Shot intentionally omits these two production-only columns.
  const production = new Map(db.all<{ id: string; shotSpecJson: string | null; approvalStatus: string }>(
    `SELECT id, shot_spec_json AS shotSpecJson, approval_status AS approvalStatus
     FROM shots WHERE episode_id = ?`,
    snapshot.episodeId,
  ).map((row) => [row.id, row]));
  const rawRows = new Map(db.all<Record<string, SqlParam>>(
    `SELECT * FROM shots WHERE episode_id = ?`, snapshot.episodeId,
  ).map((row) => [String(row.id), row]));
  const rawSceneRows = new Map(db.all<Record<string, SqlParam>>(
    `SELECT * FROM scenes WHERE episode_id = ?`, snapshot.episodeId,
  ).map((row) => [String(row.id), row]));
  const shots = snapshot.shots.map((shot) => ({ ...shot, ...production.get(shot.id), rawShotRow: rawRows.has(shot.id) ? encodeSqlRow(rawRows.get(shot.id)!) : undefined }));
  const hasTable = (tableName: string) =>
    Boolean(db.get<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`, tableName));
  const dialogueApprovals = hasTable("dialogue_adaptation_approvals")
    ? db.all<{ shot_id: string; proposal_id: string; input_digest: string; approved_at: string }>(
        `SELECT a.* FROM dialogue_adaptation_approvals a JOIN shots s ON s.id = a.shot_id WHERE s.episode_id = ?`, snapshot.episodeId,
      )
    : [];
  const firstFrameReviews = hasTable("first_frame_critical_reviews")
    ? db.all<{ shot_id: string; input_digest: string; conditions_json: string; confirmed_at: string }>(
        `SELECT a.* FROM first_frame_critical_reviews a JOIN shots s ON s.id = a.shot_id WHERE s.episode_id = ?`, snapshot.episodeId,
      )
    : [];
  db.run(
    `INSERT INTO director_undo_snapshots (episode_id, project_id, undo_token, snapshot_json, created_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(episode_id) DO UPDATE SET
       undo_token = excluded.undo_token,
       snapshot_json = excluded.snapshot_json,
       created_at = excluded.created_at`,
    snapshot.episodeId,
    snapshot.projectId,
    undoToken,
    JSON.stringify({ ...snapshot, scenes: snapshot.scenes.map(scene => ({ ...scene, rawSceneRow: rawSceneRows.has(scene.id) ? encodeSqlRow(rawSceneRows.get(scene.id)!) : undefined })), shots, dialogueApprovals, firstFrameReviews, shotLinkedRows: snapshotShotLinkedRows(db, snapshot.episodeId) }),
    now,
  );
}

export function getLatestDirectorUndoToken(db: SqliteDriver, episodeId: string): string | null {
  const row = db.get<{ undo_token: string }>(
    `SELECT undo_token FROM director_undo_snapshots WHERE episode_id = ?`,
    episodeId,
  );
  return row ? String(row.undo_token) : null;
}

export function loadDirectorUndoSnapshot(
  db: SqliteDriver,
  undoToken: string,
): PersistedDirectorUndoSnapshot | null {
  const row = db.get<{ snapshot_json: string }>(
    `SELECT snapshot_json FROM director_undo_snapshots WHERE undo_token = ?`,
    undoToken,
  );
  if (!row) return null;
  try {
    return JSON.parse(String(row.snapshot_json)) as PersistedDirectorUndoSnapshot;
  } catch {
    return null;
  }
}

export function deleteDirectorUndoSnapshot(db: SqliteDriver, undoToken: string): void {
  db.run(`DELETE FROM director_undo_snapshots WHERE undo_token = ?`, undoToken);
}

function normalizeRelAssetPath(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const normalized = cleanupPathKey(raw);
  return ["assets/", ".cache/segments/", ".cache/seam-previews/", ".cache/waveforms/", "exports/.seam-previews/"].some((prefix) => normalized.startsWith(prefix)) ? normalized : null;
}

// The old shot may no longer be in the live timeline. Its standalone media must
// survive both manual cleanup and a rollback of another operation until undo expires.
export function directorUndoMediaPaths(snapshot: PersistedDirectorUndoSnapshot): string[] {
  const paths = (snapshot.takes ?? []).map((take) => take.mediaPath);
  for (const shot of snapshot.shots ?? []) {
    if (shot.endFrameMediaPath) paths.push(shot.endFrameMediaPath);
    if (shot.referenceVideoPath) paths.push(shot.referenceVideoPath);
    if (shot.preservedNativeAudio?.mediaPath) paths.push(shot.preservedNativeAudio.mediaPath);
    if (shot.spatialBlocking?.bakedRefVideoPath) paths.push(shot.spatialBlocking.bakedRefVideoPath);
    if (shot.spatialBlocking?.bakedFirstFramePath) paths.push(shot.spatialBlocking.bakedFirstFramePath);
    if (shot.spatialBlocking?.bakedLastFramePath) paths.push(shot.spatialBlocking.bakedLastFramePath);
  }
  return paths;
}

/**
 * Safely deletes ONLY files under `<projectDir>/assets/` that are not referenced by:
 * - project cover
 * - any asset's active media_path or candidate_paths_json or spatial_world_json
 * - ANY historical take in `takes`
 * - any persisted director undo snapshot
 */
export function cleanUnreferencedAssetsInProject(
  projectDir: string,
  db: SqliteDriver,
  options?: { previewOnly?: boolean; approved?: AssetCleanupCandidate[] },
): { removedFiles: number; freedBytes: number; candidates: AssetCleanupCandidate[]; skipped: number } {
  const assetsDir = path.join(projectDir, "assets");
  if (!existsSync(assetsDir)) {
    return { removedFiles: 0, freedBytes: 0, candidates: [], skipped: 0 };
  }

  const referenced = new Set<string>();
  const referencedIdentities = new Set<string>();
  const resolvedPaths = new Set<string>();
  const addRef = (rel: string | null | undefined) => {
    const norm = normalizeRelAssetPath(rel);
    if (!norm || !rel) return;
    referenced.add(norm);
    const diskPath = path.posix.normalize(rel.trim().replaceAll("\\", "/").replace(/^\/+/, ""));
    if (resolvedPaths.has(diskPath)) return;
    resolvedPaths.add(diskPath);
    try {
      const stat = statSync(path.join(projectDir, ...diskPath.split("/")), { bigint: true });
      if (stat.isFile() && stat.ino !== 0n && stat.dev !== 0n) {
        referencedIdentities.add(`${stat.dev}:${stat.ino}`);
      }
    } catch {
      // Conservatively keep normalized path in `referenced` even if file is missing on disk.
    }
  };

  for (const row of db.all<{ cover_asset_path: string | null }>(
    `SELECT cover_asset_path FROM projects`,
  )) {
    addRef(row.cover_asset_path);
  }

  const assetCols = new Set(
    db.all<{ name: string }>(`PRAGMA table_info(assets)`).map((c) => c.name),
  );
  const selWorld = assetCols.has("spatial_world_json")
    ? "spatial_world_json"
    : "NULL AS spatial_world_json";
  for (const row of db.all<{
    media_path: string | null;
    candidate_paths_json: string | null;
    spatial_world_json: string | null;
  }>(`SELECT media_path, candidate_paths_json, ${selWorld} FROM assets`)) {
    addRef(row.media_path);
    try {
      const candidates = JSON.parse(String(row.candidate_paths_json ?? "[]")) as unknown[];
      for (const c of candidates) {
        if (typeof c === "string") addRef(c);
      }
    } catch {
      // Ignore malformed JSON
    }
    if (row.spatial_world_json) {
      try {
        const parsed = JSON.parse(String(row.spatial_world_json)) as { worldAssetPath?: unknown };
        if (typeof parsed.worldAssetPath === "string") addRef(parsed.worldAssetPath);
      } catch {
        // Ignore malformed spatial_world_json
      }
    }
  }

  for (const row of db.all<{ media_path: string }>(`SELECT media_path FROM takes`)) {
    addRef(row.media_path);
  }

  const shotCols = new Set(
    db.all<{ name: string }>(`PRAGMA table_info(shots)`).map((c) => c.name),
  );
  if (
    shotCols.has("end_frame_media_path") ||
    shotCols.has("reference_video_path") ||
    shotCols.has("preserved_native_audio_json") ||
    shotCols.has("spatial_blocking_json")
  ) {
    const selEnd = shotCols.has("end_frame_media_path") ? "end_frame_media_path" : "NULL AS end_frame_media_path";
    const selRef = shotCols.has("reference_video_path") ? "reference_video_path" : "NULL AS reference_video_path";
    const selPna = shotCols.has("preserved_native_audio_json")
      ? "preserved_native_audio_json"
      : "NULL AS preserved_native_audio_json";
    const selSb = shotCols.has("spatial_blocking_json")
      ? "spatial_blocking_json"
      : "NULL AS spatial_blocking_json";
    for (const row of db.all<{
      end_frame_media_path: string | null;
      reference_video_path: string | null;
      preserved_native_audio_json: string | null;
      spatial_blocking_json: string | null;
    }>(`SELECT ${selEnd}, ${selRef}, ${selPna}, ${selSb} FROM shots`)) {
      addRef(row.end_frame_media_path);
      addRef(row.reference_video_path);
      if (row.preserved_native_audio_json) {
        try {
          const parsed = JSON.parse(String(row.preserved_native_audio_json)) as { mediaPath?: unknown };
          if (typeof parsed.mediaPath === "string") addRef(parsed.mediaPath);
        } catch {
          // Ignore malformed preserved_native_audio_json
        }
      }
      if (row.spatial_blocking_json) {
        try {
          const parsed = JSON.parse(String(row.spatial_blocking_json)) as {
            bakedRefVideoPath?: unknown;
            bakedFirstFramePath?: unknown;
            bakedLastFramePath?: unknown;
          };
          if (typeof parsed.bakedRefVideoPath === "string") addRef(parsed.bakedRefVideoPath);
          if (typeof parsed.bakedFirstFramePath === "string") addRef(parsed.bakedFirstFramePath);
          if (typeof parsed.bakedLastFramePath === "string") addRef(parsed.bakedLastFramePath);
        } catch {
          // Ignore malformed spatial_blocking_json
        }
      }
    }
  }

  for (const row of db.all<{ snapshot_json: string }>(
    `SELECT snapshot_json FROM director_undo_snapshots`,
  )) {
    try {
      const snap = JSON.parse(String(row.snapshot_json)) as PersistedDirectorUndoSnapshot;
      for (const mediaPath of directorUndoMediaPaths(snap)) addRef(mediaPath);
    } catch {
      // Ignore malformed snapshot
    }
  }

  const hasArchived = db.get<{ name: string }>(
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'archived_takes'`,
  );
  if (hasArchived) {
    for (const row of db.all<{ media_path: string }>(`SELECT media_path FROM archived_takes`)) {
      addRef(row.media_path);
    }
  }

  // Conservatively traverse every persisted text/JSON value, including fields added
  // by newer features and undo records. If JSON is malformed, extract any embedded path strings safely.
  const extractEmbeddedRefs = (rawText: string): void => {
    addRef(rawText);
    const matches = rawText.match(/(?:assets|\.cache\/(?:segments|seam-previews|waveforms)|exports\/\.seam-previews)\/[^\s"'<>\\]+/gi);
    if (matches) {
      for (const m of matches) addRef(m);
    }
  };
  const collect = (value: unknown): void => {
    if (typeof value === "string") addRef(value);
    else if (Array.isArray(value)) value.forEach(collect);
    else if (value && typeof value === "object") {
      for (const [key, item] of Object.entries(value)) {
        if ((key.endsWith("_json") || key.endsWith("Json")) && typeof item === "string" && item.trim()) {
          try { collect(JSON.parse(item)); } catch { extractEmbeddedRefs(item); }
        } else collect(item);
      }
    }
  };
  const tables = db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'");
  for (const { name } of tables) {
    const quoted = `"${name.replaceAll('"', '""')}"`;
    for (const row of db.all<Record<string, unknown>>(`SELECT * FROM ${quoted}`)) {
      for (const [column, value] of Object.entries(row)) {
        if (typeof value !== "string") continue;
        if (column.endsWith("_json") && value.trim()) {
          try { collect(JSON.parse(value)); } catch {
            extractEmbeddedRefs(value);
          }
        } else collect(value);
      }
    }
  }

  return stageAssetCleanup(projectDir, referenced, options, referencedIdentities);
}
